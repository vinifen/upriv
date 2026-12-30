//! Sensitive clipboard copies across Upriv (SECURITY-PLAINTEXT, the clipboard).
//!
//! Two scopes use the platform's [`ClipboardBridge`]:
//! - **Vault copies** ([`write_for_vault`]): copies made in an open vault's
//!   file manager. They carry the system's sensitive mark, clear after the
//!   vault's `[clipboard] clear_minutes` when `[clipboard] enabled` is on, and
//!   always clear when that vault's session ends (Close, Close now, quit, lost
//!   data folder).
//! - **Password copies** ([`write_sensitive_password`]): copies made from any
//!   password field (no open vault required). They carry the system's sensitive
//!   mark, clear after `[passwords].clipboard_clear_seconds` (10–600 s, default
//!   120 s), and clear when Upriv shuts down on desktop ([`clear_on_shutdown`]).
//!
//! Only a [`ClipMark`] is kept in RAM (a random copy id on Windows and Android,
//! or an ephemeral HMAC-SHA256 tag on Linux) — never the copied text — and it
//! is zeroized on drop. Clearing only empties the clipboard while it still
//! holds that exact copy, so a later copy from Upriv or another app stays.
//!
//! Because the system clipboard holds a single item, each new sensitive copy
//! replaces any earlier tracked copy and its timer. Expiration uses the greater
//! of monotonic and wall-clock elapsed time so sleep or hibernation past the
//! deadline clears immediately on wake ([`check_expired`]).

use std::fmt;
use std::io;
use std::panic::{self, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Condvar, LazyLock, Mutex, PoisonError};
use std::time::{Duration, Instant, SystemTime};

use hmac::{Hmac, KeyInit, Mac};
use rand::RngCore;
use sha2::Sha256;
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

use crate::error::{Result, UprivError};
use crate::logging::{log_event, LogLevel};
use crate::paths::DataFolder;
use crate::session::with_open_session;
use crate::settings::{load_vault_settings, VaultClipboardSection};

/// Default time before a password copy is cleared from the clipboard (120 s).
pub const PASSWORD_CLEAR_SECONDS_DEFAULT: u32 = 120;

/// Minimum allowed time before a password copy is cleared from the clipboard.
pub const PASSWORD_CLEAR_SECONDS_MIN: u32 = 10;

/// Maximum allowed time before a password copy is cleared from the clipboard.
pub const PASSWORD_CLEAR_SECONDS_MAX: u32 = 600;

fn password_clear_duration(seconds: u32) -> Duration {
    let clamped = seconds.clamp(PASSWORD_CLEAR_SECONDS_MIN, PASSWORD_CLEAR_SECONDS_MAX);
    Duration::from_secs(u64::from(clamped))
}

/// How long close, shutdown, or foreground checks wait for a clear. While the
/// copy is still Upriv's, the bridge answers at once; a clipboard that has not
/// answered by then holds another app's copy (on Wayland a read has no time
/// limit), so the caller moves on and the clear finishes on its own thread.
const CLEAR_WAIT: Duration = Duration::from_secs(2);

/// What puts a copy on the system clipboard and takes it off again, set once
/// per process: the desktop daemon's, or the phone's through its FFI callback.
pub trait ClipboardBridge: Send + Sync {
    /// Put `text` on the clipboard with the system's sensitive mark, and say
    /// how to recognize that copy later. An error of kind
    /// [`io::ErrorKind::Unsupported`] says no clipboard is reachable here, and
    /// the copy answers `clipboard_unavailable`; a write that fails part way
    /// leaves no unmarked copy behind.
    fn write_sensitive(&self, text: &str) -> io::Result<ClipMark>;
    /// Clear the clipboard while it still holds the copy `mark` names; true
    /// when it cleared. Anything copied after it is left alone. It runs on a
    /// thread of its own, which callers stop waiting for after [`CLEAR_WAIT`],
    /// so it must never hold up a later write.
    fn clear_if_current(&self, mark: &ClipMark) -> io::Result<bool>;
}

/// How a bridge recognizes its own copy, in bytes it made: an id it puts
/// beside the copy (Windows, a phone), or a keyed hash of the text where the
/// clipboard holds nothing else (Linux). Never the text. Wiped when it drops.
#[derive(Clone, PartialEq, Eq, Zeroize, ZeroizeOnDrop)]
pub struct ClipMark(Vec<u8>);

/// The key [`ClipMark::of_text`] hashes under: made once per run, never stored.
static TEXT_KEY: LazyLock<Zeroizing<[u8; 32]>> = LazyLock::new(|| {
    let mut key = Zeroizing::new([0u8; 32]);
    rand::rngs::OsRng.fill_bytes(key.as_mut());
    key
});

impl ClipMark {
    pub fn new(bytes: Vec<u8>) -> Self {
        Self(bytes)
    }

    /// A mark of 16 random bytes, for a bridge that puts an id of its own
    /// beside its copy.
    pub fn random() -> Self {
        let mut bytes = vec![0u8; 16];
        rand::rngs::OsRng.fill_bytes(&mut bytes);
        Self(bytes)
    }

    /// The mark of a copy a bridge can recognize only by its text:
    /// HMAC-SHA256 of the text under a key made once per run, so the mark
    /// tells nothing about the text. The same text copied again has the
    /// same mark.
    pub fn of_text(text: &str) -> Self {
        let mut mac = Hmac::<Sha256>::new_from_slice(TEXT_KEY.as_slice())
            .expect("HMAC takes a key of any length");
        mac.update(text.as_bytes());
        Self(mac.finalize().as_bytes().to_vec())
    }

    pub fn as_bytes(&self) -> &[u8] {
        &self.0
    }
}

impl fmt::Debug for ClipMark {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("ClipMark(<redacted>)")
    }
}

static BRIDGE: Mutex<Option<Arc<dyn ClipboardBridge>>> = Mutex::new(None);
/// Serializes OS clipboard writes with tracker registration so a slower write
/// never overwrites the tracker after a newer write landed.
static WRITE_GATE: Mutex<()> = Mutex::new(());

/// Send every later copy to `bridge`. With none, a copy answers
/// `clipboard_unavailable`, and the app copies on its own, unmarked.
pub fn set_bridge(bridge: Arc<dyn ClipboardBridge>) {
    *BRIDGE.lock().unwrap_or_else(PoisonError::into_inner) = Some(bridge);
}

fn bridge() -> Option<Arc<dyn ClipboardBridge>> {
    BRIDGE
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .clone()
}

#[derive(Clone)]
enum ClipOwner {
    Password,
    Vault {
        vault_dir: PathBuf,
        vault_id: String,
    },
}

impl ClipOwner {
    fn is_vault(&self, dir: &Path) -> bool {
        matches!(self, Self::Vault { vault_dir, .. } if vault_dir == dir)
    }
}

#[derive(Clone, Copy)]
enum ClearReason {
    Close,
    Expired,
    Shutdown,
}

impl ClearReason {
    fn as_str(self) -> &'static str {
        match self {
            Self::Close => "close",
            Self::Expired => "expired",
            Self::Shutdown => "shutdown",
        }
    }
}

struct TrackedClip {
    generation: u64,
    owner: ClipOwner,
    mark: ClipMark,
    copied_mono: Instant,
    copied_wall: SystemTime,
    ttl: Option<Duration>,
}

impl TrackedClip {
    /// Time left until this copy expires, or `None` when timed clearing is off.
    /// Takes the larger of monotonic and wall-clock elapsed time so sleep or
    /// hibernation past the deadline expires at once while backwards NTP jumps
    /// still honor monotonic time.
    fn remaining(&self, now_mono: Instant, now_wall: SystemTime) -> Option<Duration> {
        let ttl = self.ttl?;
        let elapsed_mono = now_mono.saturating_duration_since(self.copied_mono);
        let elapsed_wall = now_wall
            .duration_since(self.copied_wall)
            .unwrap_or(Duration::ZERO);
        let elapsed = elapsed_mono.max(elapsed_wall);
        Some(ttl.saturating_sub(elapsed))
    }
}

/// Bounded foreground recheck attempts on Android (immediate active callback
/// plus the delayed post-focus check) so an already-replaced clipboard is not
/// re-checked on every future foreground return.
const RECHECK_ATTEMPTS: u8 = 2;

/// An expired copy that could not be verified while the app was in the
/// background or before window focus settled (Android 10+ hides
/// `primaryClipDescription` until the activity holds window focus).
/// Re-checked on foreground return ([`check_expired`]) up to [`RECHECK_ATTEMPTS`]
/// times, or until cleared or superseded by a newer copy.
struct PendingRecheck {
    generation: u64,
    owner: ClipOwner,
    mark: ClipMark,
    attempts_left: u8,
}

/// An asynchronous expiry clear currently running on `upriv-clipboard-clear`,
/// tracked so `clear_for_vault` and `clear_on_shutdown` wait up to
/// [`CLEAR_WAIT`] before dropping a vault or exiting the process.
struct InFlightClear {
    generation: u64,
    owner: ClipOwner,
    done: Arc<(Mutex<bool>, Condvar)>,
}

struct TrackerState {
    current: Option<TrackedClip>,
    expired_pending: Option<PendingRecheck>,
    in_flight_clear: Option<InFlightClear>,
    generation: u64,
    worker_alive: bool,
    /// Android 10+ hides the clipboard description from background apps, so an
    /// expired timer retry stays queued for foreground checks.
    retain_unmatched_expiry: bool,
}

impl TrackerState {
    fn new() -> Self {
        Self {
            current: None,
            expired_pending: None,
            in_flight_clear: None,
            generation: 0,
            worker_alive: false,
            retain_unmatched_expiry: cfg!(target_os = "android"),
        }
    }
}

static TRACKER: LazyLock<(Mutex<TrackerState>, Condvar)> =
    LazyLock::new(|| (Mutex::new(TrackerState::new()), Condvar::new()));

fn lock_tracker() -> std::sync::MutexGuard<'static, TrackerState> {
    TRACKER.0.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Drop guard kept by an open vault session: when the session ends (Close,
/// Close now, quit, lost data folder), clears the clipboard if it still holds
/// a copy made in this vault.
pub struct ClipHold {
    vault_dir: PathBuf,
}

impl ClipHold {
    pub fn new(vault_dir: PathBuf) -> Self {
        Self { vault_dir }
    }
}

impl Drop for ClipHold {
    fn drop(&mut self) {
        clear_for_vault(&self.vault_dir);
    }
}

fn ttl_from_settings(settings: &VaultClipboardSection) -> Option<Duration> {
    if settings.enabled {
        let minutes =
            crate::settings::vault_settings::clamp_clipboard_clear_minutes(settings.clear_minutes);
        Some(Duration::from_secs(u64::from(minutes) * 60))
    } else {
        None
    }
}

fn write_marked_with_bridge(text: &str) -> Result<ClipMark> {
    let bridge = bridge().ok_or(UprivError::ClipboardUnavailable)?;
    // A bridge that panics fails the copy without poisoning any lock.
    panic::catch_unwind(AssertUnwindSafe(|| bridge.write_sensitive(text)))
        .unwrap_or_else(|_| Err(io::Error::other("the clipboard bridge failed")))
        .map_err(|error| match error.kind() {
            io::ErrorKind::Unsupported => UprivError::ClipboardUnavailable,
            _ => UprivError::Io(error),
        })
}

fn record_tracked(owner: ClipOwner, mark: ClipMark, ttl: Option<Duration>) {
    let mut state = lock_tracker();
    state.generation = state.generation.wrapping_add(1);
    let generation = state.generation;
    state.expired_pending = None;
    state.current = Some(TrackedClip {
        generation,
        owner,
        mark,
        copied_mono: Instant::now(),
        copied_wall: SystemTime::now(),
        ttl,
    });
    if ttl.is_some() {
        ensure_timer_worker(&mut state);
    }
    TRACKER.1.notify_all();
}

fn ensure_timer_worker(state: &mut TrackerState) {
    if state.worker_alive {
        return;
    }
    state.worker_alive = true;
    let spawned = std::thread::Builder::new()
        .name("upriv-clipboard-timer".into())
        .spawn(run_clipboard_timer);
    if spawned.is_err() {
        state.worker_alive = false;
        log_event(LogLevel::Warn, "clipboard_timer_skipped", &[]);
    }
}

fn run_clipboard_timer() {
    let (_, wake) = &*TRACKER;
    let mut state = lock_tracker();
    loop {
        let Some(remaining) = state
            .current
            .as_ref()
            .and_then(|clip| clip.remaining(Instant::now(), SystemTime::now()))
        else {
            state.worker_alive = false;
            return;
        };
        if !remaining.is_zero() {
            state = wake
                .wait_timeout(state, remaining)
                .unwrap_or_else(PoisonError::into_inner)
                .0;
            continue;
        }
        let Some(expired) = state.current.take() else {
            continue;
        };
        let retain = state.retain_unmatched_expiry;
        drop(state);

        // Run the OS clear on its own thread so a hung clipboard owner (e.g.
        // Wayland) never blocks the timer worker or later copies.
        let generation = expired.generation;
        spawn_clear_for_expiry(expired.owner, expired.mark, generation, retain);

        state = lock_tracker();
    }
}

fn log_clear_event(event: &str, level: LogLevel, owner: &ClipOwner, reason: ClearReason) {
    match owner {
        ClipOwner::Vault { vault_id, .. } => {
            log_event(
                level,
                event,
                &[("id", vault_id.as_str()), ("reason", reason.as_str())],
            );
        }
        ClipOwner::Password => {
            log_event(
                level,
                event,
                &[("scope", "password"), ("reason", reason.as_str())],
            );
        }
    }
}

/// Signal an [`InFlightClear`] on scope exit (even on panic) and remove it
/// from `TRACKER` if it is still the registered one.
struct InFlightClearGuard {
    generation: u64,
    done: Arc<(Mutex<bool>, Condvar)>,
}

impl Drop for InFlightClearGuard {
    fn drop(&mut self) {
        {
            let mut state = lock_tracker();
            if state
                .in_flight_clear
                .as_ref()
                .is_some_and(|flight| flight.generation == self.generation)
            {
                state.in_flight_clear = None;
            }
        }
        let mut finished = self.done.0.lock().unwrap_or_else(PoisonError::into_inner);
        *finished = true;
        self.done.1.notify_all();
    }
}

fn wait_for_in_flight(done: &Arc<(Mutex<bool>, Condvar)>) {
    let deadline = Instant::now() + CLEAR_WAIT;
    let mut finished = done.0.lock().unwrap_or_else(PoisonError::into_inner);
    while !*finished {
        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
            break;
        };
        finished = done
            .1
            .wait_timeout(finished, remaining)
            .unwrap_or_else(PoisonError::into_inner)
            .0;
    }
}

/// Spawn a non-blocking clear for an expired timer. When `retain` is true
/// (Android background restriction) and the clear returned `Ok(false)` while
/// no newer copy replaced it, keep the mark for bounded foreground rechecks.
fn spawn_clear_for_expiry(owner: ClipOwner, mark: ClipMark, generation: u64, retain: bool) {
    let Some(bridge) = bridge() else {
        return;
    };
    let done = Arc::new((Mutex::new(false), Condvar::new()));
    {
        let mut state = lock_tracker();
        if state.generation != generation {
            return;
        }
        state.in_flight_clear = Some(InFlightClear {
            generation,
            owner: owner.clone(),
            done: Arc::clone(&done),
        });
    }
    let owner_for_log = owner.clone();
    let done_for_thread = Arc::clone(&done);
    let spawned = std::thread::Builder::new()
        .name("upriv-clipboard-clear".into())
        .spawn(move || {
            let _guard = InFlightClearGuard {
                generation,
                done: done_for_thread,
            };
            if lock_tracker().generation != generation {
                return;
            }
            let cleared = panic::catch_unwind(AssertUnwindSafe(|| bridge.clear_if_current(&mark)));
            match cleared {
                Ok(Ok(true)) => {
                    log_clear_event(
                        "clipboard_cleared",
                        LogLevel::Info,
                        &owner,
                        ClearReason::Expired,
                    );
                }
                Ok(Ok(false)) => {
                    if retain {
                        let mut state = lock_tracker();
                        if state.generation == generation && state.current.is_none() {
                            state.expired_pending = Some(PendingRecheck {
                                generation,
                                owner,
                                mark,
                                attempts_left: RECHECK_ATTEMPTS,
                            });
                        }
                    }
                }
                Ok(Err(_)) | Err(_) => {
                    log_clear_event(
                        "clipboard_clear_failed",
                        LogLevel::Warn,
                        &owner,
                        ClearReason::Expired,
                    );
                }
            }
        });
    if spawned.is_err() {
        drop(InFlightClearGuard { generation, done });
        log_clear_event(
            "clipboard_clear_failed",
            LogLevel::Warn,
            &owner_for_log,
            ClearReason::Expired,
        );
    }
}

/// Clear `mark` on a worker thread, waiting at most [`CLEAR_WAIT`]. Returns
/// `true` when the bridge reported it cleared before the wait ran out.
/// Skips the clear if a newer copy replaced `generation` before it ran.
fn clear_mark_bounded(
    owner: ClipOwner,
    mark: ClipMark,
    generation: u64,
    reason: ClearReason,
) -> bool {
    let Some(bridge) = bridge() else {
        return false;
    };
    let (answered, answer) = mpsc::channel();
    let owner_for_thread = owner.clone();
    let clearing = std::thread::Builder::new()
        .name("upriv-clipboard-clear".into())
        .spawn(move || {
            if lock_tracker().generation != generation {
                let _ = answered.send(false);
                return;
            }
            // A clear that panics is one that failed, and the copy stays.
            let cleared = panic::catch_unwind(AssertUnwindSafe(|| bridge.clear_if_current(&mark)));
            let did_clear = match cleared {
                Ok(Ok(true)) => {
                    log_clear_event(
                        "clipboard_cleared",
                        LogLevel::Info,
                        &owner_for_thread,
                        reason,
                    );
                    true
                }
                Ok(Ok(false)) => false,
                Ok(Err(_)) | Err(_) => {
                    log_clear_event(
                        "clipboard_clear_failed",
                        LogLevel::Warn,
                        &owner_for_thread,
                        reason,
                    );
                    false
                }
            };
            let _ = answered.send(did_clear);
        });
    match clearing {
        Ok(_) => match answer.recv_timeout(CLEAR_WAIT) {
            Ok(did_clear) => did_clear,
            Err(RecvTimeoutError::Timeout) => {
                log_clear_event("clipboard_clear_late", LogLevel::Info, &owner, reason);
                false
            }
            Err(RecvTimeoutError::Disconnected) => false,
        },
        Err(_) => {
            log_clear_event("clipboard_clear_failed", LogLevel::Warn, &owner, reason);
            false
        }
    }
}

/// Put `text`, copied in the file manager of the open vault `vault_id`, on
/// the system clipboard with the system's sensitive mark. Clears after the
/// vault's `[clipboard] clear_minutes` when `[clipboard] enabled` is on, and
/// always clears when the vault closes while the clipboard still holds it.
///
/// The text is neither kept nor logged. Answers `vault_not_open` for a vault
/// that is not open, and `clipboard_unavailable` where no bridge is set.
pub fn write_for_vault(root: &DataFolder, vault_id: &str, text: &str) -> Result<()> {
    let vault_dir = root.vault_dir(vault_id)?;
    with_open_session(&vault_dir, |session| {
        let settings = load_vault_settings(&vault_dir)
            .map(|settings| settings.clipboard)
            .unwrap_or_default();
        let ttl = ttl_from_settings(&settings);
        let _write_guard = WRITE_GATE.lock().unwrap_or_else(PoisonError::into_inner);
        let mark = write_marked_with_bridge(text)?;
        record_tracked(
            ClipOwner::Vault {
                vault_dir: session.vault_dir.clone(),
                vault_id: session.vault_id.clone(),
            },
            mark,
            ttl,
        );
        Ok(())
    })
}

/// Put `text`, copied from a password field, on the system clipboard with the
/// system's sensitive mark. Clears after `clear_seconds` (clamped to
/// `PASSWORD_CLEAR_SECONDS_MIN..=PASSWORD_CLEAR_SECONDS_MAX`) and on desktop
/// shutdown while the clipboard still holds it.
///
/// Does not require an open vault. The text is neither kept nor logged.
/// Answers `clipboard_unavailable` where no bridge is set.
pub fn write_sensitive_password(text: &str, clear_seconds: u32) -> Result<()> {
    let _write_guard = WRITE_GATE.lock().unwrap_or_else(PoisonError::into_inner);
    let mark = write_marked_with_bridge(text)?;
    record_tracked(
        ClipOwner::Password,
        mark,
        Some(password_clear_duration(clear_seconds)),
    );
    Ok(())
}

/// Apply updated `[passwords].clipboard_clear_seconds` to any currently tracked
/// password copy, shortening or extending its timer in place.
pub(crate) fn reconfigure_password_timer(clear_seconds: u32) {
    let mut state = lock_tracker();
    let Some(current) = state.current.as_mut() else {
        return;
    };
    if !matches!(current.owner, ClipOwner::Password) {
        return;
    }
    current.ttl = Some(password_clear_duration(clear_seconds));
    ensure_timer_worker(&mut state);
    TRACKER.1.notify_all();
}

/// Apply updated `[clipboard]` settings to any currently tracked copy owned
/// by `vault_dir`: shortens, extends, or cancels its timer in place.
pub(crate) fn reconfigure_for_vault(vault_dir: &Path, settings: &VaultClipboardSection) {
    let mut state = lock_tracker();
    let Some(current) = state.current.as_mut() else {
        return;
    };
    if !current.owner.is_vault(vault_dir) {
        return;
    }
    let ttl = ttl_from_settings(settings);
    current.ttl = ttl;
    if ttl.is_some() {
        ensure_timer_worker(&mut state);
    }
    TRACKER.1.notify_all();
}

/// Clear the clipboard if the currently tracked copy belongs to `vault_dir`.
/// Called when a vault's open session drops.
pub(crate) fn clear_for_vault(vault_dir: &Path) {
    let (pending, in_flight) = {
        let mut state = lock_tracker();
        let from_current = state
            .current
            .as_ref()
            .is_some_and(|clip| clip.owner.is_vault(vault_dir))
            .then(|| state.current.take())
            .flatten()
            .map(|clip| (clip.owner, clip.mark, clip.generation));
        let from_recheck = state
            .expired_pending
            .as_ref()
            .is_some_and(|item| item.owner.is_vault(vault_dir))
            .then(|| state.expired_pending.take())
            .flatten()
            .map(|item| (item.owner, item.mark, item.generation));
        let in_flight = state
            .in_flight_clear
            .as_ref()
            .filter(|flight| flight.owner.is_vault(vault_dir))
            .map(|flight| Arc::clone(&flight.done));
        if from_current.is_some() {
            TRACKER.1.notify_all();
        }
        (from_current.or(from_recheck), in_flight)
    };
    if let Some((owner, mark, generation)) = pending {
        clear_mark_bounded(owner, mark, generation, ClearReason::Close);
    }
    if let Some(done) = in_flight {
        wait_for_in_flight(&done);
    }
}

/// Check whether the tracked copy has already expired (e.g. after desktop
/// sleep/resume or returning to the foreground on Android) and clear it now.
/// Returns `true` when the clipboard was cleared.
pub fn check_expired() -> bool {
    let candidate = {
        let mut state = lock_tracker();
        let now_mono = Instant::now();
        let now_wall = SystemTime::now();
        let is_due = state
            .current
            .as_ref()
            .and_then(|clip| clip.remaining(now_mono, now_wall))
            .is_some_and(|rem| rem.is_zero());
        let retain = state.retain_unmatched_expiry;
        if is_due {
            let clip = state.current.take().expect("checked above");
            TRACKER.1.notify_all();
            let remaining = if retain {
                RECHECK_ATTEMPTS.saturating_sub(1)
            } else {
                0
            };
            Some((clip.owner, clip.mark, clip.generation, remaining))
        } else if let Some(recheck) = state.expired_pending.take() {
            let remaining = if retain {
                recheck.attempts_left.saturating_sub(1)
            } else {
                0
            };
            Some((recheck.owner, recheck.mark, recheck.generation, remaining))
        } else {
            None
        }
    };
    let Some((owner, mark, generation, remaining_attempts)) = candidate else {
        return false;
    };
    let recheck_backup = (remaining_attempts > 0).then(|| (owner.clone(), mark.clone()));
    let cleared = clear_mark_bounded(owner, mark, generation, ClearReason::Expired);
    if !cleared {
        if let Some((owner, mark)) = recheck_backup {
            let mut state = lock_tracker();
            if state.generation == generation && state.current.is_none() {
                state.expired_pending = Some(PendingRecheck {
                    generation,
                    owner,
                    mark,
                    attempts_left: remaining_attempts,
                });
            }
        }
    }
    cleared
}

/// Clear any remaining tracked copy (such as a password copy when no vault is
/// open) before the desktop daemon exits.
pub fn clear_on_shutdown() {
    let (pending, in_flight) = {
        let mut state = lock_tracker();
        let from_current = state
            .current
            .take()
            .map(|clip| (clip.owner, clip.mark, clip.generation));
        let from_recheck = state
            .expired_pending
            .take()
            .map(|item| (item.owner, item.mark, item.generation));
        let in_flight = state
            .in_flight_clear
            .as_ref()
            .map(|flight| Arc::clone(&flight.done));
        TRACKER.1.notify_all();
        (from_current.or(from_recheck), in_flight)
    };
    if let Some((owner, mark, generation)) = pending {
        clear_mark_bounded(owner, mark, generation, ClearReason::Shutdown);
    }
    if let Some(done) = in_flight {
        wait_for_in_flight(&done);
    }
}

/// Process-wide clipboard bridge and tracker state are shared by clipboard
/// tests and session-level app-settings save tests; serialize them in tests.
#[cfg(test)]
pub(crate) static CLIPBOARD_TEST_LOCK: Mutex<()> = Mutex::new(());

#[cfg(test)]
mod tests {
    use super::*;
    use crate::settings::{load_vault_settings, save_vault_settings};
    use crate::test_support::{data_folder_with, quiet_settings, FAST_KDF};
    use crate::vault::{close_vault, close_vault_now, create_vault, open_vault};
    use std::sync::MutexGuard;

    const PW: &[u8] = b"pass-word-ok";

    /// A clipboard in RAM. Each write is a new copy with a number of its own,
    /// as a bridge's copy id is; `outside` is a copy another app made.
    #[derive(Default)]
    struct FakeClipboard {
        state: Mutex<FakeState>,
    }

    #[derive(Default)]
    struct FakeState {
        text: Option<String>,
        copy: u32,
        cleared: u32,
        fail_clear: bool,
        /// Simulates Android 10+ hiding the clipboard while in background.
        background_hidden: bool,
    }

    impl FakeClipboard {
        fn state(&self) -> MutexGuard<'_, FakeState> {
            self.state.lock().unwrap()
        }

        fn outside(&self, text: &str) {
            let mut state = self.state();
            state.copy += 1;
            state.text = Some(text.to_owned());
        }
    }

    impl ClipboardBridge for FakeClipboard {
        fn write_sensitive(&self, text: &str) -> io::Result<ClipMark> {
            let mut state = self.state();
            state.copy += 1;
            state.text = Some(text.to_owned());
            Ok(ClipMark::new(state.copy.to_le_bytes().to_vec()))
        }

        fn clear_if_current(&self, mark: &ClipMark) -> io::Result<bool> {
            let mut state = self.state();
            if state.fail_clear {
                return Err(io::Error::other("refused"));
            }
            if state.background_hidden {
                return Ok(false);
            }
            if mark.as_bytes() != state.copy.to_le_bytes() {
                return Ok(false);
            }
            state.text = None;
            state.cleared += 1;
            Ok(true)
        }
    }

    /// The fake bridge is set until this drops, and no other test sets one meanwhile.
    struct BridgeSet(#[allow(dead_code)] MutexGuard<'static, ()>);

    impl Drop for BridgeSet {
        fn drop(&mut self) {
            reset_clipboard_for_test();
        }
    }

    fn reset_clipboard_for_test() {
        *BRIDGE.lock().unwrap_or_else(PoisonError::into_inner) = None;
        let mut state = lock_tracker();
        state.generation = state.generation.wrapping_add(1);
        state.current = None;
        state.expired_pending = None;
        state.in_flight_clear = None;
        state.retain_unmatched_expiry = cfg!(target_os = "android");
        TRACKER.1.notify_all();
    }

    /// Wait up to `limit` for `condition` to hold.
    fn wait_until(limit: Duration, mut condition: impl FnMut() -> bool) -> bool {
        let start = Instant::now();
        while start.elapsed() < limit {
            if condition() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        condition()
    }

    /// A data folder with the open vaults `ids`, and a fake clipboard set as
    /// the bridge until the returned [`BridgeSet`] drops.
    fn open_vaults(ids: &[&str]) -> (BridgeSet, Arc<FakeClipboard>, tempfile::TempDir, DataFolder) {
        let set = BridgeSet(
            CLIPBOARD_TEST_LOCK
                .lock()
                .unwrap_or_else(PoisonError::into_inner),
        );
        reset_clipboard_for_test();
        let clipboard = Arc::new(FakeClipboard::default());
        set_bridge(clipboard.clone());
        let (tmp, root) = data_folder_with(&[]);
        for id in ids {
            create_vault(&root, quiet_settings(id, id), PW, FAST_KDF).unwrap();
            open_vault(&root, id, PW).unwrap();
        }
        (set, clipboard, tmp, root)
    }

    fn setup_bridge_only() -> (BridgeSet, Arc<FakeClipboard>) {
        let set = BridgeSet(
            CLIPBOARD_TEST_LOCK
                .lock()
                .unwrap_or_else(PoisonError::into_inner),
        );
        reset_clipboard_for_test();
        let clipboard = Arc::new(FakeClipboard::default());
        set_bridge(clipboard.clone());
        (set, clipboard)
    }

    #[test]
    fn a_copy_is_cleared_when_its_vault_closes() {
        let (_set, clipboard, _tmp, root) = open_vaults(&["notes"]);
        write_for_vault(&root, "notes", "secret line").unwrap();
        assert_eq!(clipboard.state().text.as_deref(), Some("secret line"));
        close_vault(&root, "notes").unwrap();
        assert_eq!(clipboard.state().text, None);
        assert_eq!(clipboard.state().cleared, 1);
    }

    #[test]
    fn a_copy_still_clears_on_close_when_timed_clearing_is_disabled() {
        let (_set, clipboard, _tmp, root) = open_vaults(&["notes"]);
        let dir = root.vault_dir("notes").unwrap();
        let mut settings = load_vault_settings(&dir).unwrap();
        settings.clipboard.enabled = false;
        save_vault_settings(&dir, &settings).unwrap();

        write_for_vault(&root, "notes", "secret line").unwrap();
        assert!(lock_tracker().current.as_ref().unwrap().ttl.is_none());
        close_vault(&root, "notes").unwrap();
        assert_eq!(clipboard.state().text, None);
        assert_eq!(clipboard.state().cleared, 1);
    }

    #[test]
    fn a_second_copy_replaces_the_first_and_close_now_clears_it() {
        let (_set, clipboard, _tmp, root) = open_vaults(&["notes"]);
        write_for_vault(&root, "notes", "same").unwrap();
        write_for_vault(&root, "notes", "same").unwrap();
        assert_eq!(clipboard.state().cleared, 0);
        assert_eq!(clipboard.state().text.as_deref(), Some("same"));
        close_vault_now(&root, "notes").unwrap();
        assert_eq!(clipboard.state().text, None);
        assert_eq!(clipboard.state().cleared, 1);
    }

    #[test]
    fn a_copy_made_after_it_stays_when_the_vault_closes() {
        let (_set, clipboard, _tmp, root) = open_vaults(&["notes"]);
        write_for_vault(&root, "notes", "secret line").unwrap();
        clipboard.outside("from another app");
        close_vault(&root, "notes").unwrap();
        assert_eq!(clipboard.state().text.as_deref(), Some("from another app"));
        assert_eq!(clipboard.state().cleared, 0);
    }

    #[test]
    fn a_copy_in_one_vault_stays_when_another_closes() {
        let (_set, clipboard, _tmp, root) = open_vaults(&["notes", "photos"]);
        write_for_vault(&root, "notes", "from notes").unwrap();
        close_vault(&root, "photos").unwrap();
        assert_eq!(clipboard.state().text.as_deref(), Some("from notes"));
        close_vault(&root, "notes").unwrap();
        assert_eq!(clipboard.state().text, None);
    }

    #[test]
    fn only_the_vault_whose_copy_is_in_place_clears_it() {
        let (_set, clipboard, _tmp, root) = open_vaults(&["notes", "photos"]);
        write_for_vault(&root, "notes", "from notes").unwrap();
        write_for_vault(&root, "photos", "from photos").unwrap();
        close_vault(&root, "notes").unwrap();
        assert_eq!(clipboard.state().text.as_deref(), Some("from photos"));
        close_vault(&root, "photos").unwrap();
        assert_eq!(clipboard.state().text, None);
    }

    #[test]
    fn a_lost_data_folder_clears_the_copy_of_its_open_vault() {
        let (_set, clipboard, _tmp, root) = open_vaults(&["notes"]);
        write_for_vault(&root, "notes", "secret line").unwrap();
        let vault_dir = root.vault_dir("notes").unwrap();
        assert!(crate::session::abandon_session(&vault_dir));
        assert_eq!(clipboard.state().text, None);
    }

    #[test]
    fn a_clear_that_fails_leaves_the_copy_and_the_close_goes_on() {
        let (_set, clipboard, _tmp, root) = open_vaults(&["notes"]);
        write_for_vault(&root, "notes", "secret line").unwrap();
        clipboard.state().fail_clear = true;
        close_vault(&root, "notes").unwrap();
        assert_eq!(clipboard.state().text.as_deref(), Some("secret line"));
    }

    #[test]
    fn a_password_copy_works_without_an_open_vault_and_clears_on_shutdown() {
        let (_set, clipboard) = setup_bridge_only();
        write_sensitive_password("s3cr3t-password", PASSWORD_CLEAR_SECONDS_DEFAULT).unwrap();
        assert_eq!(clipboard.state().text.as_deref(), Some("s3cr3t-password"));
        assert_eq!(
            lock_tracker().current.as_ref().unwrap().ttl,
            Some(Duration::from_secs(u64::from(
                PASSWORD_CLEAR_SECONDS_DEFAULT
            )))
        );
        clear_on_shutdown();
        assert_eq!(clipboard.state().text, None);
        assert_eq!(clipboard.state().cleared, 1);
    }

    #[test]
    fn a_password_copy_clamps_configured_seconds_and_reconfigures_in_place() {
        let (_set, clipboard) = setup_bridge_only();
        write_sensitive_password("pw-1", 3).unwrap();
        assert_eq!(
            lock_tracker().current.as_ref().unwrap().ttl,
            Some(Duration::from_secs(u64::from(PASSWORD_CLEAR_SECONDS_MIN)))
        );
        reconfigure_password_timer(900);
        assert_eq!(
            lock_tracker().current.as_ref().unwrap().ttl,
            Some(Duration::from_secs(u64::from(PASSWORD_CLEAR_SECONDS_MAX)))
        );
        reconfigure_password_timer(45);
        assert_eq!(
            lock_tracker().current.as_ref().unwrap().ttl,
            Some(Duration::from_secs(45))
        );
        clear_on_shutdown();
        assert_eq!(clipboard.state().text, None);
    }

    #[test]
    fn saving_settings_at_a_path_leaves_the_active_password_timer_alone() {
        let (_set, clipboard) = setup_bridge_only();
        write_sensitive_password("pw-1", 30).unwrap();
        let dir = tempfile::tempdir().unwrap();
        crate::paths::initialize_data_folder(dir.path()).unwrap();
        let mut settings = crate::settings::AppSettings::default();
        settings.passwords.clipboard_clear_seconds = 300;
        crate::settings::save_app_settings_at(
            dir.path(),
            &settings,
            &crate::settings::AppListChanges::default(),
        )
        .unwrap();
        assert_eq!(
            lock_tracker().current.as_ref().unwrap().ttl,
            Some(Duration::from_secs(30))
        );
        clear_on_shutdown();
        assert_eq!(clipboard.state().text, None);
    }

    #[test]
    fn a_password_copy_stays_when_a_vault_closes_and_clears_on_shutdown() {
        let (_set, clipboard, _tmp, root) = open_vaults(&["notes"]);
        write_for_vault(&root, "notes", "from notes").unwrap();
        write_sensitive_password("new-pass", PASSWORD_CLEAR_SECONDS_DEFAULT).unwrap();
        close_vault(&root, "notes").unwrap();
        assert_eq!(clipboard.state().text.as_deref(), Some("new-pass"));
        clear_on_shutdown();
        assert_eq!(clipboard.state().text, None);
    }

    #[test]
    fn timed_expiry_clears_the_clipboard_automatically() {
        let (_set, clipboard) = setup_bridge_only();
        let mark = write_marked_with_bridge("temp-secret").unwrap();
        record_tracked(ClipOwner::Password, mark, Some(Duration::from_millis(50)));
        assert_eq!(clipboard.state().text.as_deref(), Some("temp-secret"));
        assert!(wait_until(Duration::from_secs(2), || {
            clipboard.state().text.is_none()
        }));
        assert_eq!(clipboard.state().cleared, 1);
    }

    #[test]
    fn timed_expiry_leaves_another_apps_later_copy_alone() {
        let (_set, clipboard) = setup_bridge_only();
        let mark = write_marked_with_bridge("temp-secret").unwrap();
        record_tracked(ClipOwner::Password, mark, Some(Duration::from_millis(50)));
        clipboard.outside("other app text");
        std::thread::sleep(Duration::from_millis(120));
        assert_eq!(clipboard.state().text.as_deref(), Some("other app text"));
        assert_eq!(clipboard.state().cleared, 0);
    }

    #[test]
    fn wall_clock_expiry_clears_immediately_on_check_expired() {
        let (_set, clipboard) = setup_bridge_only();
        write_sensitive_password("sleep-secret", PASSWORD_CLEAR_SECONDS_DEFAULT).unwrap();
        // Simulate the device sleeping past the wall deadline while the
        // monotonic clock stayed paused.
        {
            let mut state = lock_tracker();
            let clip = state.current.as_mut().unwrap();
            clip.copied_wall = SystemTime::now()
                - Duration::from_secs(u64::from(PASSWORD_CLEAR_SECONDS_DEFAULT) + 5);
        }
        assert!(check_expired());
        assert_eq!(clipboard.state().text, None);
        assert_eq!(clipboard.state().cleared, 1);
    }

    #[test]
    fn android_background_expiry_rechecks_and_clears_on_foreground() {
        let (_set, clipboard) = setup_bridge_only();
        lock_tracker().retain_unmatched_expiry = true;
        clipboard.state().background_hidden = true;
        let mark = write_marked_with_bridge("phone-secret").unwrap();
        record_tracked(ClipOwner::Password, mark, Some(Duration::from_millis(40)));
        assert!(wait_until(Duration::from_secs(2), || {
            lock_tracker().expired_pending.is_some()
        }));
        // Still hidden in background, so the clipboard is untouched.
        assert_eq!(clipboard.state().text.as_deref(), Some("phone-secret"));
        // Return to foreground: an early check before window focus arrives
        // retains the pending mark so the subsequent focused check clears it.
        assert!(!check_expired());
        assert!(lock_tracker().expired_pending.is_some());
        clipboard.state().background_hidden = false;
        assert!(check_expired());
        assert!(lock_tracker().expired_pending.is_none());
        assert_eq!(clipboard.state().text, None);
        assert_eq!(clipboard.state().cleared, 1);
    }

    #[test]
    fn android_recheck_drops_pending_mark_after_bounded_attempts() {
        let (_set, clipboard) = setup_bridge_only();
        lock_tracker().retain_unmatched_expiry = true;
        clipboard.state().background_hidden = true;
        let mark = write_marked_with_bridge("phone-secret").unwrap();
        record_tracked(ClipOwner::Password, mark, Some(Duration::from_millis(40)));
        assert!(wait_until(Duration::from_secs(2), || {
            lock_tracker().expired_pending.is_some()
        }));
        // Another app replaced the clipboard while Upriv was away.
        clipboard.state().background_hidden = false;
        clipboard.outside("other-app");
        assert!(!check_expired());
        assert!(lock_tracker().expired_pending.is_some());
        assert!(!check_expired());
        assert!(lock_tracker().expired_pending.is_none());
    }

    #[test]
    fn reconfiguring_a_vault_clamps_minutes_and_updates_active_timer() {
        let (_set, clipboard, _tmp, root) = open_vaults(&["notes"]);
        let dir = root.vault_dir("notes").unwrap();
        write_for_vault(&root, "notes", "vault-text").unwrap();
        assert_eq!(
            lock_tracker().current.as_ref().unwrap().ttl,
            Some(Duration::from_secs(120))
        );
        // Out-of-range values are clamped to 1..=1440 minutes.
        reconfigure_for_vault(
            &dir,
            &VaultClipboardSection {
                enabled: true,
                clear_minutes: 9999,
            },
        );
        assert_eq!(
            lock_tracker().current.as_ref().unwrap().ttl,
            Some(Duration::from_secs(
                u64::from(crate::settings::vault_settings::CLIPBOARD_CLEAR_MINUTES_MAX) * 60
            ))
        );
        // Turning off timed clearing drops the TTL while keeping the close hold.
        reconfigure_for_vault(
            &dir,
            &VaultClipboardSection {
                enabled: false,
                clear_minutes: 2,
            },
        );
        assert!(lock_tracker().current.as_ref().unwrap().ttl.is_none());
        // Turning it back on with a past copy time expires immediately.
        {
            let mut state = lock_tracker();
            let clip = state.current.as_mut().unwrap();
            clip.copied_wall = SystemTime::now() - Duration::from_secs(90);
        }
        reconfigure_for_vault(
            &dir,
            &VaultClipboardSection {
                enabled: true,
                clear_minutes: 1,
            },
        );
        assert!(wait_until(Duration::from_secs(2), || {
            clipboard.state().text.is_none()
        }));
        close_vault(&root, "notes").unwrap();
    }

    /// A clipboard held by another app that does not answer: its clear
    /// returns only once the test lets it, and says so.
    struct Unanswered {
        answer: Mutex<mpsc::Receiver<()>>,
        ended: mpsc::Sender<()>,
    }

    impl ClipboardBridge for Unanswered {
        fn write_sensitive(&self, _text: &str) -> io::Result<ClipMark> {
            Ok(ClipMark::random())
        }

        fn clear_if_current(&self, _mark: &ClipMark) -> io::Result<bool> {
            let _ = self.answer.lock().unwrap().recv();
            let _ = self.ended.send(());
            Ok(false)
        }
    }

    #[test]
    fn a_clipboard_that_does_not_answer_holds_the_close_only_for_its_wait() {
        let (_set, _clipboard, _tmp, root) = open_vaults(&["notes"]);
        let (answer, answered) = mpsc::channel();
        let (ended, clear_ended) = mpsc::channel();
        set_bridge(Arc::new(Unanswered {
            answer: Mutex::new(answered),
            ended,
        }));
        write_for_vault(&root, "notes", "secret line").unwrap();
        let started = std::time::Instant::now();
        close_vault(&root, "notes").unwrap();
        let waited = started.elapsed();
        assert!(waited >= CLEAR_WAIT, "{waited:?}");
        assert!(waited < CLEAR_WAIT + Duration::from_secs(10), "{waited:?}");
        // Nothing waits on that clear: the vault opens and copies again.
        open_vault(&root, "notes", PW).unwrap();
        write_for_vault(&root, "notes", "another line").unwrap();
        // Once the clipboard answers, the clear ends on its own thread.
        assert!(clear_ended.try_recv().is_err());
        drop(answer);
        clear_ended.recv_timeout(Duration::from_secs(10)).unwrap();
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_copy_needs_an_open_vault_and_a_bridge() {
        let (_set, _clipboard, _tmp, root) = open_vaults(&["notes"]);
        close_vault(&root, "notes").unwrap();
        assert!(matches!(
            write_for_vault(&root, "notes", "x"),
            Err(UprivError::VaultNotOpen(_))
        ));
        open_vault(&root, "notes", PW).unwrap();
        reset_clipboard_for_test();
        assert!(matches!(
            write_for_vault(&root, "notes", "x"),
            Err(UprivError::ClipboardUnavailable)
        ));
        assert!(matches!(
            write_sensitive_password("x", PASSWORD_CLEAR_SECONDS_DEFAULT),
            Err(UprivError::ClipboardUnavailable)
        ));
    }

    #[test]
    fn a_bridge_that_panics_fails_the_copy_and_keeps_the_session() {
        struct Panicking;
        impl ClipboardBridge for Panicking {
            fn write_sensitive(&self, _text: &str) -> io::Result<ClipMark> {
                panic!("bridge");
            }
            fn clear_if_current(&self, _mark: &ClipMark) -> io::Result<bool> {
                panic!("bridge");
            }
        }
        let (_set, _clipboard, _tmp, root) = open_vaults(&["notes"]);
        set_bridge(Arc::new(Panicking));
        assert!(matches!(
            write_for_vault(&root, "notes", "x"),
            Err(UprivError::Io(_))
        ));
        // The session still answers, and its close drops a hold that clears nothing.
        crate::vault::fs_write_file(&root, "notes", "/a.txt", b"kept").unwrap();
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_bridge_with_no_clipboard_here_answers_unavailable() {
        struct NoDisplay;
        impl ClipboardBridge for NoDisplay {
            fn write_sensitive(&self, _text: &str) -> io::Result<ClipMark> {
                Err(io::Error::new(io::ErrorKind::Unsupported, "no display"))
            }
            fn clear_if_current(&self, _mark: &ClipMark) -> io::Result<bool> {
                Ok(false)
            }
        }
        let (_set, _clipboard, _tmp, root) = open_vaults(&["notes"]);
        set_bridge(Arc::new(NoDisplay));
        assert!(matches!(
            write_for_vault(&root, "notes", "x"),
            Err(UprivError::ClipboardUnavailable)
        ));
        assert!(matches!(
            write_sensitive_password("x", PASSWORD_CLEAR_SECONDS_DEFAULT),
            Err(UprivError::ClipboardUnavailable)
        ));
    }

    #[test]
    fn a_text_mark_is_the_same_for_the_same_text_and_never_the_text() {
        let mark = ClipMark::of_text("secret line");
        assert_eq!(mark, ClipMark::of_text("secret line"));
        assert_ne!(mark, ClipMark::of_text("secret line "));
        assert_eq!(mark.as_bytes().len(), 32);
        assert!(!mark.as_bytes().windows(6).any(|part| part == b"secret"));
        assert_ne!(ClipMark::random(), ClipMark::random());
        assert_eq!(format!("{mark:?}"), "ClipMark(<redacted>)");
    }

    #[test]
    fn no_log_line_holds_the_copied_text() {
        let (_set, _clipboard, tmp, root) = open_vaults(&["notes"]);
        write_for_vault(&root, "notes", "do-not-log-this-line").unwrap();
        close_vault(&root, "notes").unwrap();
        write_sensitive_password("do-not-log-this-password", PASSWORD_CLEAR_SECONDS_DEFAULT)
            .unwrap();
        clear_on_shutdown();
        for entry in walkdir(tmp.path()) {
            let bytes = std::fs::read(&entry).unwrap_or_default();
            let text = String::from_utf8_lossy(&bytes);
            assert!(
                !text.contains("do-not-log-this-line")
                    && !text.contains("do-not-log-this-password"),
                "{} holds the copied text",
                entry.display()
            );
        }
    }

    /// Every regular file under `dir`.
    fn walkdir(dir: &std::path::Path) -> Vec<std::path::PathBuf> {
        let mut files = Vec::new();
        let mut stack = vec![dir.to_path_buf()];
        while let Some(next) = stack.pop() {
            for entry in std::fs::read_dir(&next).into_iter().flatten().flatten() {
                let path = entry.path();
                if path.is_dir() {
                    stack.push(path);
                } else {
                    files.push(path);
                }
            }
        }
        files
    }
}
