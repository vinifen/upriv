//! In-process vault sessions and surface unlock throttle (SECURITY-CRYPTO).
//!
//! One map per process (desktop daemon / mobile FFI). Closing Upriv clears it.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard, PoisonError, TryLockError};
use std::time::{Duration, Instant};

use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

use crate::calls::CallLock;
use crate::error::{Result, UprivError};
use crate::store::{Keyring, OpenedStore, StoreAnchor, VaultHeader, VaultIndex};

mod ended;
mod jobs;

use ended::{end_session, is_ended};
pub(crate) use ended::{
    end_sessions_under, end_taken_session, is_letting_go, leave_behind, vault_gone,
    wait_all_let_go, wait_let_go,
};
pub use ended::{take_ended_vaults, EndedVault};
pub(crate) use jobs::{
    active_job_for_vault, is_quitting, last_panic_at, Job, JobKind, JobWatch, ProgressReader,
    STOP_POLL,
};
pub use jobs::{
    hurry_job, job_status, log_request_panic, note_panic, skip_job_backup, stop_all_jobs, stop_job,
    JobStatus, JobStep, JobStop,
};

const FAILURE_WINDOW: Duration = Duration::from_secs(60);
const BLOCK_DURATION: Duration = Duration::from_secs(60);
const FAILURES_BEFORE_BLOCK: usize = 5;

#[derive(Zeroize, ZeroizeOnDrop)]
pub struct OpenSession {
    pub vault_id: String,
    /// The vault's name as `vault_settings.toml` gave it at open. A rename needs the
    /// vault closed, so it holds for the session; the explorer's root shows it.
    pub display_name: String,
    /// When the unlock landed (ISO-8601 UTC), which the vault list shows
    /// while the vault is open. Only in RAM.
    #[zeroize(skip)]
    pub opened_at: String,
    #[zeroize(skip)]
    pub vault_dir: PathBuf,
    #[zeroize(skip)]
    pub header: VaultHeader,
    /// The store the unlock opened, told apart from any other at its path.
    #[zeroize(skip)]
    pub(crate) anchor: Arc<StoreAnchor>,
    /// The keys of the header's top block. Wiped when the session drops.
    #[zeroize(skip)]
    pub keys: Keyring,
    #[zeroize(skip)]
    pub index: VaultIndex,
    /// Writers must set this; `close_vault` reseals the index regardless until then.
    pub dirty: bool,
    /// Explorer cache invalidation — bumped on every committed mutation, when
    /// a file's problem mark changes, and when an unclaimed blob is deleted.
    #[zeroize(skip)]
    pub tree_revision: u64,
    /// OS mount (FUSE/WinFsp). Declared before `lock` so drop unmounts before
    /// the process lock file is released.
    #[zeroize(skip)]
    pub mount: Option<crate::mount::MountedVault>,
    /// Where the attach of `mount` stands.
    #[zeroize(skip)]
    pub attach: AttachState,
    /// The plain-file folder of an open `plain_text` vault.
    #[zeroize(skip)]
    pub(crate) plain: Option<crate::vault::PlainSession>,
    /// Process lockfile; released when the session is dropped.
    #[zeroize(skip)]
    pub lock: Option<crate::lockfile::VaultLock>,
    /// Whether the close writes its backup zip.
    #[zeroize(skip)]
    pub(crate) close_backup: CloseBackup,
    /// Set for a session an import opened: the vault is not open to the
    /// person while files go in ([`is_vault_ingest_at`]).
    #[zeroize(skip)]
    pub(crate) ingest: Option<IngestMark>,
    /// Files and folders an import staged that are not in the sealed index yet.
    #[zeroize(skip)]
    pub unsealed_imports: u64,
    /// The earliest an import's next seal runs: the last seal's end plus
    /// `SEAL_PACE` times its length (`vault::fs`). `None` before this
    /// session's first seal.
    #[zeroize(skip)]
    pub(crate) next_paced_seal: Option<Instant>,
    /// Where the files the file manager imports wait for the disk, each in a
    /// call of its own.
    #[zeroize(skip)]
    pub(crate) import_line: Arc<crate::vault::import_line::CallLine>,
    /// Blob files named in the session and not yet flushed with the index.
    #[zeroize(skip)]
    pub(crate) staged_blobs: crate::store::StagedBlobs,
    /// In-RAM partial-chunk write buffers and cached blob handles for active
    /// sequential writes. Plaintext buffers zeroize on flush or drop.
    #[zeroize(skip)]
    pub(crate) pending_writes: crate::store::PendingChunkWrites,
    /// Writes waiting for the next index seal, with its timer. Every seal
    /// clears it.
    #[zeroize(skip)]
    pub deferred: Option<DeferredWrites>,
    /// The file-manager layout (root `.upriv-workspace.json`) written since
    /// the last seal. Layout is not vault data, so it waits in RAM for the
    /// next seal or close instead of sealing the index on its own.
    pub pending_layout: Option<Zeroizing<Vec<u8>>>,
    /// The stop flag of the pass after the open running on this session
    /// (`vault_blobs_update`, `vault::update_blobs`); a close sets it.
    #[zeroize(skip)]
    pub(crate) blobs_update: Option<Arc<AtomicBool>>,
    /// The open found the sealed storage value and its copy in `vault_settings.toml`
    /// disagreeing and reset both: no unlocked folder attaches to this
    /// session, even when the reset could not be written.
    #[zeroize(skip)]
    pub storage_reset: bool,
    /// Drop guard for copies made in this vault's file manager. When the
    /// session ends, clears the clipboard if it still holds this vault's copy.
    #[zeroize(skip)]
    pub(crate) clip: crate::clipboard::ClipHold,
}

/// Where the unlocked folder attach of an open encrypted vault stands.
#[derive(Debug, Clone, Default)]
pub enum AttachState {
    /// None runs: none was asked (a phone, a plain-text vault, an import's
    /// session, an open the UI has not followed with one yet), or the last
    /// one ended. The session's mount says whether it left a folder.
    #[default]
    Idle,
    /// `vault_unlocked_folder_attach` runs. Setting the flag stops it.
    Running(Arc<AtomicBool>),
}

/// Changes the sealed index does not name yet: range writes and resizes,
/// whose chunks are in their blobs while the sealed index still names the
/// bytes from before them; files and folders made through the unlocked
/// folder; and staged imports.
#[derive(Debug, Clone)]
pub struct DeferredWrites {
    /// Names this batch, so a timer seals only the batch it was started for.
    pub batch: u64,
    /// When the batch's timer seals it.
    pub due: Instant,
    /// Plaintext bytes the batch's writes and growths wrote.
    pub bytes: u64,
    /// Blobs the batch's writes and resizes wrote to, checked for dead
    /// ciphertext after the seal.
    pub blob_ids: HashSet<String>,
}

impl OpenSession {
    pub(crate) fn from_opened(
        vault_id: String,
        display_name: String,
        vault_dir: PathBuf,
        opened: OpenedStore,
        anchor: Arc<StoreAnchor>,
    ) -> Self {
        let clip = crate::clipboard::ClipHold::new(vault_dir.clone());
        let staged_blobs = crate::store::StagedBlobs::default();
        #[cfg(target_os = "linux")]
        staged_blobs
            .shards()
            .bind_data(&anchor.store().join(crate::store::DATA_DIR_NAME));
        Self {
            vault_id,
            display_name,
            opened_at: crate::time::utc_timestamp_iso_millis(),
            vault_dir,
            anchor,
            header: opened.header,
            keys: opened.keys,
            index: opened.index,
            dirty: false,
            tree_revision: 0,
            mount: None,
            attach: AttachState::Idle,
            plain: None,
            lock: None,
            close_backup: CloseBackup::Settings,
            ingest: None,
            unsealed_imports: 0,
            next_paced_seal: None,
            import_line: Arc::default(),
            staged_blobs,
            pending_writes: crate::store::PendingChunkWrites::default(),
            deferred: None,
            pending_layout: None,
            blobs_update: None,
            storage_reset: false,
            clip,
        }
    }

    /// Logical size and modification time of `node`, including any buffered
    /// tail bytes not yet flushed into its `.blob`.
    #[cfg_attr(not(any(target_os = "linux", windows)), allow(dead_code))]
    pub(crate) fn file_size_and_mtime(&self, node: &crate::store::VaultNode) -> (u64, u64) {
        self.pending_writes.file_size_and_mtime(node)
    }

    /// What the next seal of this session's tree writes its records and key
    /// copies with.
    pub(crate) fn records(&mut self) -> crate::store::Records<'_> {
        crate::store::Records {
            keys: &self.keys,
            index: &mut self.index,
        }
    }

    /// Blobs were written since the last seal and are not flushed: a drive
    /// that went away and came back may lack them.
    pub(crate) fn has_unflushed(&self) -> bool {
        self.staged_blobs.has_written()
    }

    /// Record and flush the staged blobs ([`crate::store::StagedBlobs::sync`])
    /// for the seal of the tree as it is now.
    pub(crate) fn sync_staged_blobs(&mut self, due: crate::store::RecordsDue) -> Result<()> {
        let mut records = crate::store::Records {
            keys: &self.keys,
            index: &mut self.index,
        };
        self.staged_blobs.sync(&mut records, due)
    }
}

#[derive(Default)]
struct UnlockThrottle {
    failures: Vec<Instant>,
    blocked_until: Option<Instant>,
}

/// One open session, with what names it beside it: a list of the open vaults
/// never waits for the work that holds one of them.
struct SessionEntry {
    vault_id: String,
    display_name: String,
    opened_at: String,
    anchor: Arc<StoreAnchor>,
    session: Arc<Mutex<OpenSession>>,
}

static SESSIONS: LazyLock<Mutex<HashMap<PathBuf, SessionEntry>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static THROTTLE: LazyLock<Mutex<HashMap<PathBuf, UnlockThrottle>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
/// One Argon2 unlock/create at a time in this process (RAM + insert_session race).
static UNLOCK_GATE: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));
/// Vault dirs mid-close (`take_session` … flush done). Covers the gap where
/// the session map is empty but flush still runs against the current root.
static CLOSING: LazyLock<Mutex<HashMap<PathBuf, Closing>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
/// Vault dirs mid-open / mid-create-seed (before `insert_session`). Refcounted so
/// overlapping `open_vault` calls keep the mark until the last guard drops.
/// `rename_vault` honors this without waiting on Argon2 or using `UNLOCK_GATE`.
static PREPARING: LazyLock<Mutex<HashMap<PathBuf, usize>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
/// What works on each vault's backups, by vault dir.
static BACKUPS_IN_USE: LazyLock<Mutex<HashMap<PathBuf, BackupsInUse>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
/// Serializes create (and other dir-scoped writes) per `vaults/<id>/`.
static VAULT_DIR_GATES: LazyLock<Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
/// Serializes vault folder create + deep rename (slug alloc / `fs::rename`).
static VAULT_REGISTRY_GATE: CallLock = CallLock::new();
/// Which whole-data-folder job is running right now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum DataFolderJob {
    Export,
    Delete,
}

struct RunningDataFolderJob {
    root: PathBuf,
    canonical_upriv: Option<PathBuf>,
    kind: DataFolderJob,
}

/// The single whole-data-folder job running in this process (export or delete).
static DATA_FOLDER_JOB: LazyLock<Mutex<Option<RunningDataFolderJob>>> =
    LazyLock::new(|| Mutex::new(None));

/// Lock one of the process-wide tables or gates. Work that panicked while it
/// held one leaves the lock poisoned, and what it holds is still whole: each
/// change to a table is one insert, removal, or count, and a gate holds
/// nothing. So the lock is taken as it is: one failed job never leaves every
/// open and export of a vault refused until Upriv restarts.
pub(crate) fn lock_table<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// True for an answer of a failed unlock that counts once for the unlock
/// limit: a wrong password, an earlier password of the vault, and a password
/// that cannot settle a pending password change.
pub(crate) fn counts_as_failed_unlock(error: &UprivError) -> bool {
    matches!(
        error,
        UprivError::WrongPassword
            | UprivError::PasswordOutdated
            | UprivError::PasswordChangeInterrupted
    )
}

/// Serialize Argon2-bound work for the whole process (`open` + create seed).
pub fn with_unlock_lock<T>(f: impl FnOnce() -> Result<T>) -> Result<T> {
    let _held = lock_table(&UNLOCK_GATE);
    f()
}

fn vault_dir_gate(vault_dir: &Path) -> Arc<Mutex<()>> {
    lock_table(&VAULT_DIR_GATES)
        .entry(vault_dir.to_path_buf())
        .or_insert_with(|| Arc::new(Mutex::new(())))
        .clone()
}

/// Exclusive critical section for one vault directory (create TOCTOU).
pub fn with_vault_dir_lock<T>(vault_dir: &Path, f: impl FnOnce() -> Result<T>) -> Result<T> {
    let gate = vault_dir_gate(vault_dir);
    let _held = lock_table(&gate);
    f()
}

/// Same section as [`with_vault_dir_lock`], without waiting.
/// A holder (a password or Unlock effort change, open, rename) makes the caller
/// return [`UprivError::VaultBusy`].
pub fn try_with_vault_dir_lock<T>(vault_dir: &Path, f: impl FnOnce() -> Result<T>) -> Result<T> {
    let gate = vault_dir_gate(vault_dir);
    let _held = match gate.try_lock() {
        Ok(guard) => guard,
        Err(TryLockError::WouldBlock) => return Err(UprivError::VaultBusy),
        Err(TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
    };
    f()
}

/// Process-wide identity lock: slug allocation + `vaults/<id>/` create/rename.
pub fn with_vault_registry_lock<T>(f: impl FnOnce() -> Result<T>) -> Result<T> {
    let _held = VAULT_REGISTRY_GATE.lock();
    f()
}

/// Lock two vault directories in `Path` order (avoids A→B / B→A deadlock).
pub fn with_vault_dir_locks<T>(
    first: &Path,
    second: &Path,
    f: impl FnOnce() -> Result<T>,
) -> Result<T> {
    if first == second {
        return with_vault_dir_lock(first, f);
    }
    let (a, b) = if first.as_os_str() <= second.as_os_str() {
        (first, second)
    } else {
        (second, first)
    };
    with_vault_dir_lock(a, || with_vault_dir_lock(b, f))
}

fn lock_sessions() -> MutexGuard<'static, HashMap<PathBuf, SessionEntry>> {
    lock_table(&SESSIONS)
}

fn lock_throttle() -> MutexGuard<'static, HashMap<PathBuf, UnlockThrottle>> {
    lock_table(&THROTTLE)
}

pub fn is_vault_open_at(vault_dir: &Path) -> bool {
    lock_sessions().contains_key(vault_dir)
}

/// When the open vault at `vault_dir` was unlocked; `None` while it is not open.
pub fn vault_opened_at(vault_dir: &Path) -> Option<String> {
    let sessions = lock_sessions();
    sessions.get(vault_dir).map(|entry| entry.opened_at.clone())
}

/// Whether a session's close writes its backup zip.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CloseBackup {
    /// As the vault's `[backup]` settings say: a person's open.
    Settings,
    /// Never: an import that fills a vault it just made, which holds nothing
    /// a backup would keep yet, or an import into a vault whose person turned
    /// Back up when it ends off.
    Never,
    /// Always, whatever `[backup] enabled` and `skip_unchanged` say: an import
    /// into a vault whose person asked for a backup when it ends. A hurried
    /// close (Close now) still writes none.
    Always,
}

/// The vault folders an import's session holds, read without any session's
/// lock, which the import holds while it writes.
static INGESTS: LazyLock<Mutex<HashSet<PathBuf>>> = LazyLock::new(|| Mutex::new(HashSet::new()));

/// Marks a session as an import's for as long as the session lives: the
/// session owns it, so the mark goes whenever the session goes (a close, a
/// session let go, a quit).
pub(crate) struct IngestMark {
    vault_dir: PathBuf,
}

impl IngestMark {
    pub(crate) fn enter(vault_dir: &Path) -> Self {
        lock_table(&INGESTS).insert(vault_dir.to_path_buf());
        Self {
            vault_dir: vault_dir.to_path_buf(),
        }
    }
}

impl Drop for IngestMark {
    fn drop(&mut self) {
        lock_table(&INGESTS).remove(&self.vault_dir);
    }
}

/// True while an import's session holds the vault: files go into it, and the
/// person sees it as importing, never as open.
pub(crate) fn is_vault_ingest_at(vault_dir: &Path) -> bool {
    lock_table(&INGESTS).contains(vault_dir)
}

/// Ids of the sessions open under `vaults_dir`.
pub(crate) fn open_session_ids_under(vaults_dir: &Path) -> Vec<String> {
    lock_sessions()
        .iter()
        .filter(|(dir, _)| dir.starts_with(vaults_dir))
        .map(|(_, open)| open.vault_id.clone())
        .collect()
}

/// Take the session at `vault_dir` out of the table without waiting for the
/// work that still holds it. That work fails on its own, and the session's
/// keys are wiped and its mount released when the last of it lets go. True
/// when a session was there.
pub(crate) fn abandon_session(vault_dir: &Path) -> bool {
    let taken = lock_sessions().remove(vault_dir);
    taken.is_some()
}

/// [`abandon_session`] when work on this session panicked while it held it:
/// its index may be half changed, so nothing of it is saved. True when it was
/// such a session.
pub(crate) fn abandon_broken_session(vault_dir: &Path) -> bool {
    let broken = lock_sessions()
        .get(vault_dir)
        .is_some_and(|open| open.session.is_poisoned());
    broken && abandon_session(vault_dir)
}

pub fn open_session_ids() -> Vec<String> {
    lock_sessions()
        .values()
        .map(|open| open.vault_id.clone())
        .collect()
}

/// Refuse export and the password and Unlock effort changes while this vault is
/// open, closing, or already held.
pub fn ensure_vault_session_closed(vault_dir: &Path) -> Result<()> {
    if is_vault_open_at(vault_dir) || is_vault_closing_at(vault_dir) {
        return Err(UprivError::VaultMustBeClosed);
    }
    if is_vault_preparing_at(vault_dir) {
        return Err(UprivError::VaultBusy);
    }
    Ok(())
}

/// Refuse data folder switch while any vault is open, mid-close, held for
/// export / a password or Unlock effort change / open / create, Argon2 is in
/// flight, a backup is being copied or moved, or a data folder export or
/// delete is running.
///
/// UI also blocks queued opening/creating rows before core work starts. This is
/// the process-side backstop so setup RPCs cannot race unlock, flush, export,
/// delete, or a password / Unlock effort rewrite.
pub fn vault_activity_blocks_root_switch() -> bool {
    if !open_session_ids().is_empty() {
        return true;
    }
    if is_data_folder_export_running() || is_data_folder_delete_running() {
        return true;
    }
    if any_closing() {
        return true;
    }
    if any_preparing() || any_backups_in_use() {
        return true;
    }
    is_unlock_in_flight()
}

/// True while `with_unlock_lock` holds the process Argon2 gate (open/create seed).
pub fn is_unlock_in_flight() -> bool {
    #[cfg(test)]
    if OVERLOOKS_UNLOCKS.get() {
        return false;
    }
    matches!(UNLOCK_GATE.try_lock(), Err(TryLockError::WouldBlock))
}

#[cfg(test)]
thread_local! {
    /// This thread does not see the unlocks of the tests that run beside it.
    static OVERLOOKS_UNLOCKS: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Run `f` as if no unlock ran: the tests share the process, so one that
/// unlocks a vault of its own would refuse what `f` changes in another.
#[cfg(test)]
pub(crate) fn overlooking_unlocks<T>(f: impl FnOnce() -> T) -> T {
    OVERLOOKS_UNLOCKS.set(true);
    let done = f();
    OVERLOOKS_UNLOCKS.set(false);
    done
}

fn any_closing() -> bool {
    !lock_table(&CLOSING).is_empty()
}

/// The vault folders of every open session, running close, and open or
/// create that has not inserted its session yet.
pub(crate) fn busy_vault_dirs() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = lock_sessions().keys().cloned().collect();
    dirs.extend(lock_table(&CLOSING).keys().cloned());
    dirs.extend(
        lock_table(&PREPARING)
            .iter()
            .filter(|(_, count)| **count > 0)
            .map(|(dir, _)| dir.clone()),
    );
    dirs
}

fn any_preparing() -> bool {
    lock_table(&PREPARING).values().any(|count| *count > 0)
}

pub fn is_vault_closing_at(vault_dir: &Path) -> bool {
    lock_table(&CLOSING).contains_key(vault_dir)
}

/// Where an in-flight close of this vault is. `None` when no close is running.
pub fn vault_close_step_at(vault_dir: &Path) -> Option<CloseStep> {
    lock_table(&CLOSING)
        .get(vault_dir)
        .map(|closing| CloseStep {
            phase: closing.phase,
            backup: (closing.phase == ClosePhase::Backup).then(|| closing.backup.status()),
        })
}

/// A quit closes vaults in sequence. Hold requests for the ones still open
/// under the same lock order as ClosingGuard::enter.
static SKIP_ON_QUIT: LazyLock<Mutex<HashSet<PathBuf>>> =
    LazyLock::new(|| Mutex::new(HashSet::new()));

pub(crate) fn skip_quit_backup(vault_dir: &Path) -> bool {
    let mut queued = lock_table(&SKIP_ON_QUIT);
    let open = is_vault_open_at(vault_dir);
    let closes = lock_table(&CLOSING);
    if let Some(close) = closes.get(vault_dir) {
        if close.phase == ClosePhase::Rotate {
            return false;
        }
        close.backup.skip_close_backup();
    } else if open {
        queued.insert(vault_dir.to_path_buf());
    } else {
        return false;
    }
    true
}

/// Make the close running for this vault finish the Close now way, or with
/// `backup_only` stop only the zip it writes now. False when no close runs,
/// or with `backup_only` when that close writes no zip now.
pub(crate) fn hurry_close_at(vault_dir: &Path, backup_only: bool) -> bool {
    if backup_only && is_quitting() {
        return skip_quit_backup(vault_dir);
    }
    let closes = lock_table(&CLOSING);
    let Some(closing) = closes.get(vault_dir) else {
        return false;
    };
    if backup_only {
        return closing.phase == ClosePhase::Backup && closing.backup.stop_backup();
    }
    closing.hurry.store(true, Ordering::Relaxed);
    true
}

/// True while a close of this vault runs and was told to finish the Close now
/// way. Read from the closing table alone, with no session lock, so work that
/// holds the session while the close waits for it sees the hurry.
pub(crate) fn is_close_hurried_at(vault_dir: &Path) -> bool {
    lock_table(&CLOSING)
        .get(vault_dir)
        .is_some_and(|closing| closing.hurry.load(Ordering::Relaxed))
}

/// [`hurry_close_at`] for every close running under `vaults_dir`.
pub(crate) fn hurry_closes_under(vaults_dir: &Path) {
    lock_table(&CLOSING)
        .iter()
        .filter(|(dir, _)| dir.starts_with(vaults_dir))
        .for_each(|(_, closing)| closing.hurry.store(true, Ordering::Relaxed));
}

/// True while a close runs under `vaults_dir`.
pub(crate) fn any_close_under(vaults_dir: &Path) -> bool {
    lock_table(&CLOSING)
        .keys()
        .any(|dir| dir.starts_with(vaults_dir))
}

/// True while this vault is mid-open or mid-create-seed.
pub fn is_vault_preparing_at(vault_dir: &Path) -> bool {
    lock_table(&PREPARING)
        .get(vault_dir)
        .is_some_and(|count| *count > 0)
}

/// True while a vault folder under `vaults_dir` is open or mid-close.
pub(crate) fn any_session_under(vaults_dir: &Path) -> bool {
    lock_sessions()
        .keys()
        .any(|dir| dir.starts_with(vaults_dir))
        || any_close_under(vaults_dir)
}

/// True while a vault folder under `vaults_dir` is held for open, create,
/// import, export, backup, or a password or Unlock effort change.
pub(crate) fn any_preparing_under(vaults_dir: &Path) -> bool {
    lock_table(&PREPARING)
        .iter()
        .any(|(dir, count)| *count > 0 && dir.starts_with(vaults_dir))
}

/// True when two data folder roots reach the same `.upriv` directory (same
/// path, same canonical `.upriv`, or on Unix same device and inode following
/// links).
pub(crate) fn same_data_folder_upriv(a: &Path, b: &Path) -> bool {
    if a == b {
        return true;
    }
    let a_upriv = a.join(".upriv");
    let b_upriv = b.join(".upriv");
    if let (Ok(ac), Ok(bc)) = (
        crate::host_fs::canonicalize(&a_upriv),
        crate::host_fs::canonicalize(&b_upriv),
    ) {
        if ac == bc {
            return true;
        }
    }
    same_dir_inode(&a_upriv, &b_upriv)
}

#[cfg(unix)]
fn same_dir_inode(a: &Path, b: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    let (Ok(ma), Ok(mb)) = (std::fs::metadata(a), std::fs::metadata(b)) else {
        return false;
    };
    ma.is_dir() && mb.is_dir() && ma.dev() == mb.dev() && ma.ino() == mb.ino()
}

#[cfg(not(unix))]
fn same_dir_inode(_a: &Path, _b: &Path) -> bool {
    false
}

/// True while any data folder is being copied into a zip.
pub fn is_data_folder_export_running() -> bool {
    lock_table(&DATA_FOLDER_JOB)
        .as_ref()
        .is_some_and(|job| job.kind == DataFolderJob::Export)
}

/// True while any data folder is being deleted.
pub fn is_data_folder_delete_running() -> bool {
    lock_table(&DATA_FOLDER_JOB)
        .as_ref()
        .is_some_and(|job| job.kind == DataFolderJob::Delete)
}

fn data_folder_job_busy_error(kind: DataFolderJob) -> UprivError {
    match kind {
        DataFolderJob::Export => UprivError::DataFolderExporting,
        DataFolderJob::Delete => UprivError::DataFolderDeleting(PathBuf::from(".upriv")),
    }
}

/// Refuse work that would add, move, or remove files while an export or delete
/// holds the data folder at `root` (including through another path or symlink
/// reaching the same `.upriv`).
pub(crate) fn ensure_data_folder_idle(root: &Path) -> Result<()> {
    let guard = lock_table(&DATA_FOLDER_JOB);
    let Some(running) = guard.as_ref() else {
        return Ok(());
    };
    let same = running.root == root
        || running.canonical_upriv.as_deref().is_some_and(|canon| {
            crate::host_fs::canonicalize(root.join(".upriv"))
                .ok()
                .as_deref()
                == Some(canon)
        })
        || same_dir_inode(&running.root.join(".upriv"), &root.join(".upriv"));
    if same {
        return Err(match running.kind {
            DataFolderJob::Export => UprivError::DataFolderExporting,
            DataFolderJob::Delete => UprivError::DataFolderDeleting(root.join(".upriv")),
        });
    }
    Ok(())
}

/// Marks a whole-data-folder job (export or delete) as running until dropped.
/// Only one data folder job runs at a time across the process.
pub(crate) struct DataFolderJobGuard {
    root: PathBuf,
    kind: DataFolderJob,
}

impl DataFolderJobGuard {
    pub(crate) fn enter(root: &Path, kind: DataFolderJob) -> Result<Self> {
        let mut guard = lock_table(&DATA_FOLDER_JOB);
        if let Some(running) = guard.as_ref() {
            return Err(data_folder_job_busy_error(running.kind));
        }
        let canonical_upriv = crate::host_fs::canonicalize(root.join(".upriv")).ok();
        *guard = Some(RunningDataFolderJob {
            root: root.to_path_buf(),
            canonical_upriv,
            kind,
        });
        Ok(Self {
            root: root.to_path_buf(),
            kind,
        })
    }
}

impl Drop for DataFolderJobGuard {
    fn drop(&mut self) {
        let mut guard = lock_table(&DATA_FOLDER_JOB);
        if guard
            .as_ref()
            .is_some_and(|running| running.root == self.root && running.kind == self.kind)
        {
            *guard = None;
        }
    }
}

/// What works on the backups of one vault. An entry with nothing in it goes.
#[derive(Default)]
struct BackupsInUse {
    /// The zips copies work on: a backup export, a create from a backup, a
    /// move of a backup, with the file it writes. Each copy adds its own
    /// entries, so two copies of one zip each hold it.
    read: Vec<PathBuf>,
    /// They go to the folder of the vault's new name ([`BackupsFollowGuard`]).
    following: bool,
}

impl BackupsInUse {
    fn is_empty(&self) -> bool {
        self.read.is_empty() && !self.following
    }
}

fn lock_backups_in_use() -> MutexGuard<'static, HashMap<PathBuf, BackupsInUse>> {
    lock_table(&BACKUPS_IN_USE)
}

/// True while a copy reads this vault's backups, or they follow its rename.
pub(crate) fn are_vault_backups_in_use_at(vault_dir: &Path) -> bool {
    lock_backups_in_use().contains_key(vault_dir)
}

/// The backup zips copies read now, anywhere in this process.
pub(crate) fn backups_read() -> Vec<PathBuf> {
    let in_use = lock_backups_in_use();
    in_use.values().flat_map(|held| held.read.clone()).collect()
}

/// [`are_vault_backups_in_use_at`] for any vault of this process.
fn any_backups_in_use() -> bool {
    !lock_backups_in_use().is_empty()
}

/// [`are_vault_backups_in_use_at`] for any vault under `vaults_dir`.
pub(crate) fn any_backups_in_use_under(vaults_dir: &Path) -> bool {
    lock_backups_in_use()
        .keys()
        .any(|dir| dir.starts_with(vaults_dir))
}

/// True while a copy reads the backup `zip` of the vault at `vault_dir`.
pub(crate) fn is_backup_read(vault_dir: &Path, zip: &PathBuf) -> bool {
    lock_backups_in_use()
        .get(vault_dir)
        .is_some_and(|held| held.read.contains(zip))
}

/// Refuse with [`UprivError::BackupInUse`] while a copy reads any of `zips`,
/// or the vault's backups follow its rename, so a delete or a pin never pulls
/// a backup from under either.
pub(crate) fn ensure_backups_free(vault_dir: &Path, zips: &[PathBuf]) -> Result<()> {
    let in_use = lock_backups_in_use();
    let held = in_use
        .get(vault_dir)
        .is_some_and(|held| held.following || zips.iter().any(|zip| held.read.contains(zip)));
    if held {
        return Err(UprivError::BackupInUse);
    }
    Ok(())
}

/// Holds the backup zips a copy reads: a backup export, a create from a
/// backup, or a move of one, with the file it writes. Until it is dropped,
/// delete and rename of the vault refuse, delete and pin of those zips refuse,
/// and retention leaves them. A backup is a frozen file while it is held, so
/// open, close, and every other copy stay free.
pub(crate) struct BackupReadGuard {
    vault_dir: PathBuf,
    zips: Vec<PathBuf>,
}

impl BackupReadGuard {
    /// Each zip must still be a file: retention may have removed one since
    /// the copy found it. None is held while they follow a rename.
    pub(crate) fn enter(vault_dir: &Path, zips: Vec<PathBuf>) -> Result<Self> {
        use crate::host_fs::HostFsQuery;

        let mut in_use = lock_backups_in_use();
        if in_use.get(vault_dir).is_some_and(|held| held.following) {
            return Err(UprivError::BackupInUse);
        }
        if let Some(gone) = zips.iter().find(|zip| !zip.host_is_file()) {
            return Err(UprivError::VaultPathNotFound(crate::host_fs::path_text(
                gone,
            )));
        }
        if !zips.is_empty() {
            let held = in_use.entry(vault_dir.to_path_buf()).or_default();
            held.read.extend(zips.iter().cloned());
        }
        Ok(Self {
            vault_dir: vault_dir.to_path_buf(),
            zips,
        })
    }

    /// Let go of `zip`; the others stay held, and the vault with them.
    pub(crate) fn release(&mut self, zip: &Path) {
        let (gone, kept) = std::mem::take(&mut self.zips)
            .into_iter()
            .partition(|held| held == zip);
        self.zips = kept;
        self.let_go(&gone);
    }

    /// One entry per zip of this copy; another copy of the same zip keeps its own.
    fn let_go(&self, zips: &[PathBuf]) {
        let mut in_use = lock_backups_in_use();
        let Some(held) = in_use.get_mut(&self.vault_dir) else {
            return;
        };
        for zip in zips {
            if let Some(at) = held.read.iter().position(|read| read == zip) {
                held.read.swap_remove(at);
            }
        }
        if held.is_empty() {
            in_use.remove(&self.vault_dir);
        }
    }
}

impl Drop for BackupReadGuard {
    fn drop(&mut self) {
        self.let_go(&self.zips);
    }
}

/// Holds a vault's backups while they go to the folder of its new name. Until
/// it is dropped, delete and rename of the vault refuse, and so does every
/// other work on its backups.
pub(crate) struct BackupsFollowGuard {
    vault_dir: PathBuf,
}

impl BackupsFollowGuard {
    /// `None` while another guard of the vault stands.
    /// [`UprivError::BackupInUse`] while a copy reads one of its backups.
    pub(crate) fn enter(vault_dir: &Path) -> Result<Option<Self>> {
        let mut in_use = lock_backups_in_use();
        match in_use.get(vault_dir) {
            Some(held) if held.following => return Ok(None),
            Some(_) => return Err(UprivError::BackupInUse),
            None => {}
        }
        let held = in_use.entry(vault_dir.to_path_buf()).or_default();
        held.following = true;
        Ok(Some(Self {
            vault_dir: vault_dir.to_path_buf(),
        }))
    }
}

impl Drop for BackupsFollowGuard {
    fn drop(&mut self) {
        lock_backups_in_use().remove(&self.vault_dir);
    }
}

/// Step of an in-flight close, read by the UI while `vault_close` runs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClosePhase {
    /// Packing, index flush, and state write.
    Flush,
    /// Overwriting what the vault let go of, with no key in RAM: the waiting
    /// folder, and the dead spans of the blobs edits left them in.
    Erase,
    /// Writing the close backup zip.
    Backup,
    /// Removing backups selected by retention.
    Rotate,
}

/// Where a running close stands: its step, and how far its backup got while
/// it writes one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CloseStep {
    pub phase: ClosePhase,
    /// `Some` in [`ClosePhase::Backup`]: the same progress a listed job reports.
    pub backup: Option<JobStatus>,
}

impl ClosePhase {
    pub fn as_str(self) -> &'static str {
        match self {
            ClosePhase::Flush => "flush",
            ClosePhase::Erase => "erase",
            ClosePhase::Backup => "backup",
            ClosePhase::Rotate => "rotate",
        }
    }
}

/// One close in flight.
struct Closing {
    phase: ClosePhase,
    /// Set once this close should finish the Close now way.
    hurry: Arc<AtomicBool>,
    /// How far its backup got.
    backup: JobWatch,
}

/// Mark `vault_dir` as closing until dropped (covers flush after `take_session`).
pub(crate) struct ClosingGuard {
    vault_dir: PathBuf,
    hurry: Arc<AtomicBool>,
    backup: Job,
}

impl ClosingGuard {
    pub(crate) fn enter(vault_dir: &Path) -> Self {
        let hurry = Arc::new(AtomicBool::new(false));
        // Close now ends the backup.
        let backup = Job::stopped_by(Arc::clone(&hurry));
        let mut queued = lock_table(&SKIP_ON_QUIT);
        if queued.remove(vault_dir) {
            backup.watch().skip_close_backup();
        }
        lock_table(&CLOSING).insert(
            vault_dir.to_path_buf(),
            Closing {
                phase: ClosePhase::Flush,
                hurry: Arc::clone(&hurry),
                backup: backup.watch(),
            },
        );
        Self {
            vault_dir: vault_dir.to_path_buf(),
            hurry,
            backup,
        }
    }

    pub(crate) fn hurry(&self) -> &Arc<AtomicBool> {
        &self.hurry
    }

    /// The job the close backup zip runs as.
    pub(crate) fn backup_job(&self) -> &Job {
        &self.backup
    }

    /// The job the close's erase step runs as: it follows this close, so
    /// Close now hurries it, and what it has not overwritten goes with no
    /// overwrite.
    pub(crate) fn erase_job(&self) -> Job {
        let job = Job::untracked();
        job.follow_close_of(&self.vault_dir);
        job
    }

    pub(crate) fn set_phase(&self, phase: ClosePhase) {
        if let Some(current) = lock_table(&CLOSING).get_mut(&self.vault_dir) {
            current.phase = phase;
        }
    }
}

impl Drop for ClosingGuard {
    fn drop(&mut self) {
        lock_table(&CLOSING).remove(&self.vault_dir);
    }
}

/// Mark `vault_dir` as preparing until dropped (open, create, export, or a
/// password or Unlock effort change).
pub(crate) struct PreparingGuard {
    vault_dir: PathBuf,
}

impl PreparingGuard {
    pub(crate) fn enter(vault_dir: &Path) -> Self {
        *lock_table(&PREPARING)
            .entry(vault_dir.to_path_buf())
            .or_insert(0) += 1;
        Self {
            vault_dir: vault_dir.to_path_buf(),
        }
    }

    /// One holder. Open, export, and the two changes use this so they cannot overlap.
    pub(crate) fn enter_exclusive(vault_dir: &Path) -> Result<Self> {
        let mut guard = lock_table(&PREPARING);
        if guard.get(vault_dir).is_some_and(|count| *count > 0) {
            return Err(UprivError::VaultBusy);
        }
        *guard.entry(vault_dir.to_path_buf()).or_insert(0) += 1;
        Ok(Self {
            vault_dir: vault_dir.to_path_buf(),
        })
    }
}

impl Drop for PreparingGuard {
    fn drop(&mut self) {
        let mut guard = lock_table(&PREPARING);
        match guard.get_mut(&self.vault_dir) {
            Some(count) if *count > 1 => *count -= 1,
            Some(_) => {
                guard.remove(&self.vault_dir);
            }
            None => {}
        }
    }
}

pub fn insert_session(session: OpenSession) -> Result<()> {
    let mut guard = lock_sessions();
    if guard.contains_key(&session.vault_dir) {
        return Err(UprivError::VaultAlreadyOpen(session.vault_id.clone()));
    }
    ended::forget(&session.vault_dir);
    guard.insert(
        session.vault_dir.clone(),
        SessionEntry {
            vault_id: session.vault_id.clone(),
            display_name: session.display_name.clone(),
            opened_at: session.opened_at.clone(),
            anchor: Arc::clone(&session.anchor),
            session: Arc::new(Mutex::new(session)),
        },
    );
    Ok(())
}

/// The error for a vault with no session in the table: closed, or ended by
/// core with its drive ([`ended`]).
fn not_open(vault_dir: &Path) -> UprivError {
    if is_ended(vault_dir) {
        UprivError::VaultDriveLost
    } else {
        UprivError::VaultNotOpen(crate::host_fs::path_text(vault_dir))
    }
}

pub fn take_session(vault_dir: &Path) -> Result<OpenSession> {
    let open = lock_sessions().remove(vault_dir);
    let open = open.ok_or_else(|| not_open(vault_dir))?;
    let mutex = wait_unique_session(open.session)?;
    mutex
        .into_inner()
        .map_err(|_| UprivError::VaultSessionBroken)
}

/// How often a close that took a session looks whether the work that still
/// holds it let go. Work holds it for a moment more than its lock.
const SESSION_HELD_POLL: Duration = Duration::from_millis(1);

fn wait_unique_session(mut arc: Arc<Mutex<OpenSession>>) -> Result<Mutex<OpenSession>> {
    loop {
        match Arc::try_unwrap(arc) {
            Ok(mutex) => return Ok(mutex),
            Err(remaining) => {
                drop(
                    remaining
                        .lock()
                        .map_err(|_| UprivError::VaultSessionBroken)?,
                );
                arc = remaining;
                std::thread::sleep(SESSION_HELD_POLL);
            }
        }
    }
}

/// Run `f` against the open session without removing it from the map. A
/// session whose store is no longer the one it opened ends, before `f` or
/// after the error `f` met there, and the answer is
/// [`UprivError::VaultDriveLost`].
pub fn with_open_session<T>(
    vault_dir: &Path,
    f: impl FnOnce(&mut OpenSession) -> Result<T>,
) -> Result<T> {
    let open = lock_sessions()
        .get(vault_dir)
        .map(|open| (Arc::clone(&open.session), Arc::clone(&open.anchor)));
    let (arc, anchor) = open.ok_or_else(|| not_open(vault_dir))?;
    let answer = {
        let mut session = arc.lock().map_err(|_| UprivError::VaultSessionBroken)?;
        let unflushed = session.has_unflushed();
        anchor
            .recheck(unflushed)
            .and_then(|()| f(&mut session))
            .inspect_err(|error| anchor.look_after(error, session.has_unflushed()))
    };
    drop(arc);
    if anchor.is_lost() {
        end_session(vault_dir, Some(&anchor));
        return Err(UprivError::VaultDriveLost);
    }
    answer
}

/// Fail closed if this vault is in the 60 s block window.
pub fn check_unlock_allowed(vault_dir: &Path) -> Result<()> {
    let mut guard = lock_throttle();
    let state = guard.entry(vault_dir.to_path_buf()).or_default();
    let now = Instant::now();
    if let Some(until) = state.blocked_until {
        if now < until {
            let retry = until.saturating_duration_since(now).as_secs().max(1);
            return Err(UprivError::VaultUnlockBlocked {
                retry_after_secs: retry,
            });
        }
        state.blocked_until = None;
        state.failures.clear();
    }
    Ok(())
}

pub fn record_unlock_success(vault_dir: &Path) {
    lock_throttle().remove(vault_dir);
}

pub fn record_unlock_failure(vault_dir: &Path) -> Result<()> {
    let mut guard = lock_throttle();
    let state = guard.entry(vault_dir.to_path_buf()).or_default();
    let now = Instant::now();
    state
        .failures
        .retain(|at| now.duration_since(*at) < FAILURE_WINDOW);
    state.failures.push(now);
    if state.failures.len() >= FAILURES_BEFORE_BLOCK {
        state.blocked_until = Some(now + BLOCK_DURATION);
        state.failures.clear();
        return Err(UprivError::VaultUnlockBlocked {
            retry_after_secs: BLOCK_DURATION.as_secs(),
        });
    }
    Ok(())
}

#[cfg(test)]
pub(crate) fn clear_throttle_key_for_tests(vault_dir: &Path) {
    lock_throttle().remove(vault_dir);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preparing_mark_is_refcounted() {
        let dir = PathBuf::from(format!(
            "/upriv-test-preparing-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        assert!(!is_vault_preparing_at(&dir));
        let first = PreparingGuard::enter(&dir);
        let second = PreparingGuard::enter(&dir);
        assert!(is_vault_preparing_at(&dir));
        drop(first);
        assert!(is_vault_preparing_at(&dir));
        drop(second);
        assert!(!is_vault_preparing_at(&dir));
    }

    #[test]
    fn throttle_blocks_after_five_failures() {
        let dir = PathBuf::from(format!(
            "/upriv-test-throttle-blocks-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        clear_throttle_key_for_tests(&dir);
        for _ in 0..4 {
            record_unlock_failure(&dir).expect("not blocked yet");
        }
        let err = record_unlock_failure(&dir).unwrap_err();
        assert!(matches!(err, UprivError::VaultUnlockBlocked { .. }));
        let blocked = check_unlock_allowed(&dir).unwrap_err();
        assert!(matches!(blocked, UprivError::VaultUnlockBlocked { .. }));
        clear_throttle_key_for_tests(&dir);
    }

    #[test]
    fn success_clears_failures() {
        let dir = PathBuf::from(format!(
            "/upriv-test-throttle-ok-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        clear_throttle_key_for_tests(&dir);
        for _ in 1..FAILURES_BEFORE_BLOCK {
            record_unlock_failure(&dir).expect("not blocked yet");
        }
        record_unlock_success(&dir);
        // The count starts over: the same number of failures still does not block.
        for _ in 1..FAILURES_BEFORE_BLOCK {
            record_unlock_failure(&dir).expect("count was cleared");
        }
        check_unlock_allowed(&dir).unwrap();
        clear_throttle_key_for_tests(&dir);
    }

    #[test]
    fn closing_mark_blocks_root_switch() {
        let dir = PathBuf::from(format!(
            "/upriv-test-closing-mark-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        // Only assert the positive path: ClosingGuard alone is enough to block.
        // Do not assert process-wide idle — parallel Argon2 holds UNLOCK_GATE.
        let _guard = ClosingGuard::enter(&dir);
        assert!(vault_activity_blocks_root_switch());
    }

    #[test]
    fn preparing_mark_blocks_root_switch() {
        let dir = PathBuf::from(format!(
            "/upriv-test-preparing-mark-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        assert!(!is_vault_preparing_at(&dir));
        let held = PreparingGuard::enter_exclusive(&dir).expect("enter preparing");
        assert!(is_vault_preparing_at(&dir));
        assert!(matches!(
            PreparingGuard::enter_exclusive(&dir),
            Err(UprivError::VaultBusy)
        ));
        // Positive only: another test may also hold the unlock gate.
        assert!(vault_activity_blocks_root_switch());
        drop(held);
        assert!(!is_vault_preparing_at(&dir));
    }

    #[test]
    fn backup_stop_does_not_hurry_another_phase() {
        let tmp = tempfile::tempdir().unwrap();
        let guard = ClosingGuard::enter(tmp.path());
        assert!(!hurry_close_at(tmp.path(), true));
        guard.set_phase(ClosePhase::Backup);
        let job = guard.backup_job();
        let (halted, skipped) = job.backup_step(|| {
            assert!(hurry_close_at(tmp.path(), true));
            job.halted()
        });
        assert!(halted && skipped);
        assert!(!guard.hurry().load(Ordering::Relaxed));
        assert!(!job.halted());
        // The zip ended before rotation began: a stop then is refused, not
        // taken and ignored.
        assert!(!hurry_close_at(tmp.path(), true));
        let ((), skipped) = job.backup_step(|| ());
        assert!(!skipped);
        guard.set_phase(ClosePhase::Rotate);
        assert!(!hurry_close_at(tmp.path(), true));
        assert!(!guard.backup_job().is_stopped());
        assert!(hurry_close_at(tmp.path(), false));
    }

    #[test]
    fn close_phase_follows_guard() {
        let dir = PathBuf::from(format!(
            "/upriv-test-close-phase-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        assert_eq!(vault_close_step_at(&dir), None);
        {
            let guard = ClosingGuard::enter(&dir);
            let step = vault_close_step_at(&dir).unwrap();
            assert_eq!(step.phase, ClosePhase::Flush);
            // The flush reports no backup progress, nor does the erase.
            assert_eq!(step.backup, None);
            guard.set_phase(ClosePhase::Erase);
            let step = vault_close_step_at(&dir).unwrap();
            assert_eq!(step.phase, ClosePhase::Erase);
            assert_eq!(step.backup, None);
            guard.set_phase(ClosePhase::Backup);
            guard.backup_job().set_total(400);
            guard.backup_job().advance(100);
            let step = vault_close_step_at(&dir).unwrap();
            assert_eq!(step.phase, ClosePhase::Backup);
            let backup = step.backup.unwrap();
            assert_eq!((backup.bytes_done, backup.bytes_total), (100, 400));
            assert!(is_vault_closing_at(&dir));
        }
        assert_eq!(vault_close_step_at(&dir), None);
        assert!(!is_vault_closing_at(&dir));
    }

    #[test]
    fn close_now_stops_the_close_backup() {
        let dir = PathBuf::from(format!(
            "/upriv-test-close-backup-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let guard = ClosingGuard::enter(&dir);
        assert!(!guard.backup_job().is_stopped());
        guard.hurry().store(true, Ordering::Relaxed);
        assert!(guard.backup_job().is_stopped());
    }

    /// Close now hurries the close's erase step: what it has not
    /// overwritten goes with no overwrite. Nothing stops it.
    #[test]
    fn close_now_hurries_the_close_erase() {
        let dir = PathBuf::from(format!(
            "/upriv-test-close-erase-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let guard = ClosingGuard::enter(&dir);
        let erase = guard.erase_job();
        assert!(!erase.hurried());
        guard.hurry().store(true, Ordering::Relaxed);
        assert!(erase.hurried());
        assert!(!erase.is_stopped());
    }

    /// Work a close waits for, such as a delete's take-out, follows that
    /// close: once it is told to hurry, the work's job is hurried too, and
    /// stays so.
    #[test]
    fn a_job_that_follows_a_close_is_hurried_once_that_close_is() {
        let dir = PathBuf::from(format!(
            "/upriv-test-follow-close-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let job = Job::untracked();
        job.follow_close_of(&dir);
        assert!(!job.hurried(), "no close runs");
        let guard = ClosingGuard::enter(&dir);
        assert!(!is_close_hurried_at(&dir));
        assert!(!job.hurried());
        guard.hurry().store(true, Ordering::Relaxed);
        assert!(is_close_hurried_at(&dir));
        assert!(job.hurried());
        drop(guard);
        assert!(!is_close_hurried_at(&dir));
        assert!(job.hurried(), "a hurry once seen stays");
        assert!(!Job::untracked().hurried(), "a job that follows no close");
    }

    #[test]
    fn throttle_is_keyed_by_path_string_not_inode() {
        let a = PathBuf::from(format!(
            "/upriv-test-throttle-path-a-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let b = PathBuf::from(format!(
            "/upriv-test-throttle-path-b-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        clear_throttle_key_for_tests(&a);
        clear_throttle_key_for_tests(&b);
        for _ in 0..5 {
            let _ = record_unlock_failure(&a);
        }
        check_unlock_allowed(&a).unwrap_err();
        check_unlock_allowed(&b).expect("distinct path = distinct throttle bucket");
        clear_throttle_key_for_tests(&a);
        clear_throttle_key_for_tests(&b);
    }

    #[test]
    fn work_that_panicked_holding_a_vault_leaves_it_usable() {
        let dir = PathBuf::from(format!(
            "/upriv-test-panic-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let panicked = std::panic::catch_unwind(|| {
            let _held = PreparingGuard::enter_exclusive(&dir).unwrap();
            let _ = with_vault_dir_lock(&dir, || -> Result<()> {
                with_unlock_lock(|| -> Result<()> { panic!("export went wrong") })
            });
        });
        assert!(panicked.is_err());
        // The gates it held, and the mark its guard dropped while unwinding.
        assert!(!is_vault_preparing_at(&dir));
        with_vault_dir_lock(&dir, || with_unlock_lock(|| Ok(()))).unwrap();
        try_with_vault_dir_lock(&dir, || Ok(())).unwrap();
        drop(PreparingGuard::enter_exclusive(&dir).unwrap());
    }
}
