//! Copies made in a vault's file manager (SECURITY-PLAINTEXT, the clipboard).
//!
//! Every copy Upriv writes itself goes through [`write_for_vault`]: the
//! platform's bridge puts the text on the system clipboard with the system's
//! sensitive mark, and the vault's open session keeps how to recognize that
//! copy ([`ClipHold`]), never its text. When the session ends, by any path,
//! the hold drops and clears the clipboard only while it still holds that
//! copy, so a copy made after it, in Upriv or in another app, stays. The end
//! waits for that clear at most [`CLEAR_WAIT`], so an app that holds the
//! clipboard and does not answer never holds up a close.
//!
//! A copy the system makes on its own (press and hold in a phone's editor, a
//! selection in its PDF page, any copy where no bridge is set) stays as the
//! system makes it, unmarked and not cleared.

use std::fmt;
use std::io;
use std::panic::{self, AssertUnwindSafe};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, LazyLock, Mutex, PoisonError};
use std::time::Duration;

use hmac::{Hmac, KeyInit, Mac};
use rand::RngCore;
use sha2::Sha256;
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

use crate::error::{Result, UprivError};
use crate::logging::{log_event, LogLevel};
use crate::paths::VaultRoot;
use crate::session::with_open_session;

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
    /// thread of its own, which the end of a session stops waiting for after
    /// [`CLEAR_WAIT`], so it must never hold up a later write.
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

/// The last copy a vault's file manager made: the vault's id and the mark of
/// that copy. The vault's open session keeps it, empty at the open; when the
/// session drops (Close, Close now, the closes of a quit, a data folder lost
/// while it is open), so does the hold, which clears the clipboard while the
/// clipboard still holds that copy.
#[derive(Default)]
pub struct ClipHold {
    held: Option<Held>,
}

struct Held {
    vault_id: String,
    mark: ClipMark,
}

impl ClipHold {
    /// Hold `mark` in place of the copy before it, which is forgotten and
    /// never cleared: the clipboard holds one thing, and a second copy of the
    /// same text must not clear itself.
    fn replace(&mut self, vault_id: &str, mark: ClipMark) {
        self.held = Some(Held {
            vault_id: vault_id.to_owned(),
            mark,
        });
    }
}

/// How long the end of a session waits for its clear. While the copy is still
/// Upriv's, the bridge's own serving answers at once; a clipboard that has
/// not answered by then holds another app's copy (on Wayland a read of it
/// has no time limit), so the close goes on and the clear ends on its thread.
const CLEAR_WAIT: Duration = Duration::from_secs(2);

impl Drop for ClipHold {
    fn drop(&mut self) {
        let Some(Held { vault_id, mark }) = self.held.take() else {
            return;
        };
        let Some(bridge) = bridge() else {
            return;
        };
        let (answered, answer) = mpsc::channel();
        let id = vault_id.clone();
        let clearing = std::thread::Builder::new()
            .name("upriv-clipboard-clear".into())
            .spawn(move || {
                // A clear that panics is one that failed, and the copy stays.
                let cleared =
                    panic::catch_unwind(AssertUnwindSafe(|| bridge.clear_if_current(&mark)));
                let fields = [("id", id.as_str())];
                match cleared {
                    Ok(Ok(true)) => log_event(LogLevel::Info, "clipboard_cleared", &fields),
                    Ok(Ok(false)) => {}
                    Ok(Err(_)) | Err(_) => {
                        log_event(LogLevel::Warn, "clipboard_clear_failed", &fields)
                    }
                }
                let _ = answered.send(());
            });
        let fields = [("id", vault_id.as_str())];
        match clearing {
            Ok(_) => {
                if let Err(RecvTimeoutError::Timeout) = answer.recv_timeout(CLEAR_WAIT) {
                    log_event(LogLevel::Info, "clipboard_clear_late", &fields);
                }
            }
            Err(_) => log_event(LogLevel::Warn, "clipboard_clear_failed", &fields),
        }
    }
}

/// Put `text`, copied in the file manager of the open vault `vault_id`, on
/// the system clipboard with the system's sensitive mark, and keep the mark
/// of that copy in the vault's session. The text is neither kept nor logged.
///
/// Answers `vault_not_open` for a vault that is not open, and
/// `clipboard_unavailable` where no bridge is set.
pub fn write_for_vault(root: &VaultRoot, vault_id: &str, text: &str) -> Result<()> {
    let vault_dir = root.vault_dir(vault_id)?;
    with_open_session(&vault_dir, |session| {
        let bridge = bridge().ok_or(UprivError::ClipboardUnavailable)?;
        // A bridge that panics fails the copy and leaves the session usable:
        // a panic under the session's lock would poison it.
        let mark = panic::catch_unwind(AssertUnwindSafe(|| bridge.write_sensitive(text)))
            .unwrap_or_else(|_| Err(io::Error::other("the clipboard bridge failed")))
            .map_err(|error| match error.kind() {
                io::ErrorKind::Unsupported => UprivError::ClipboardUnavailable,
                _ => UprivError::Io(error),
            })?;
        session.clip.replace(&session.vault_id, mark);
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::{quiet_config, vault_root_with, FAST_KDF};
    use crate::vault::{close_vault, close_vault_now, create_vault, open_vault};
    use std::sync::MutexGuard;

    const PW: &[u8] = b"pass-word-ok";

    /// The bridge is process-wide: the tests that set one run one at a time.
    static BRIDGE_TESTS: Mutex<()> = Mutex::new(());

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
            unset_bridge();
        }
    }

    /// A data folder with the open vaults `ids`, and a fake clipboard set as
    /// the bridge until the returned [`BridgeSet`] drops.
    fn open_vaults(ids: &[&str]) -> (BridgeSet, Arc<FakeClipboard>, tempfile::TempDir, VaultRoot) {
        let set = BridgeSet(BRIDGE_TESTS.lock().unwrap_or_else(PoisonError::into_inner));
        let clipboard = Arc::new(FakeClipboard::default());
        set_bridge(clipboard.clone());
        let (tmp, root) = vault_root_with(&[]);
        for id in ids {
            create_vault(&root, quiet_config(id, id), PW, FAST_KDF).unwrap();
            open_vault(&root, id, PW).unwrap();
        }
        (set, clipboard, tmp, root)
    }

    fn unset_bridge() {
        *BRIDGE.lock().unwrap_or_else(PoisonError::into_inner) = None;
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
        unset_bridge();
        assert!(matches!(
            write_for_vault(&root, "notes", "x"),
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
        for entry in walkdir(tmp.path()) {
            let bytes = std::fs::read(&entry).unwrap_or_default();
            let text = String::from_utf8_lossy(&bytes);
            assert!(
                !text.contains("do-not-log-this-line"),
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
