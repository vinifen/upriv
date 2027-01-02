//! Open vaults core ends by itself: their data folder is lost, or their drive
//! went away while they were open ([`StoreAnchor`]).
//!
//! A session that ends here ends as after a crash. It leaves the table at
//! once, so nothing uses it again, and a thread of its own lets it go: the
//! call that found it lost may be the plain-text sync's or the mount's, and
//! neither can wait for itself to end. Nothing is written. The vault counts as
//! busy until that thread is done, or until the person gives its data folder
//! up ([`leave_behind`]), and stays in the list of ended vaults until the
//! screen asks for it ([`take_ended_vaults`]) or the vault opens again.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::{Arc, LazyLock, Mutex, PoisonError, TryLockError, Weak};
use std::time::{Duration, Instant};

use super::{
    is_vault_ingest_at, lock_sessions, lock_table, AttachState, OpenSession, PreparingGuard,
    SessionEntry,
};
use crate::error::{Result, UprivError};
use crate::folder_probe::{within_limit, CheckKind, FOLDER_STATUS_CHECK_LIMIT};
use crate::logging::{log_event, LogLevel};
use crate::store::StoreAnchor;

/// How long an open, or a switch away from a lost data folder, waits for the
/// sessions core ended to be let go.
const LET_GO_LIMIT: Duration = Duration::from_secs(10);
const LET_GO_POLL: Duration = Duration::from_millis(20);

/// A vault whose session core ended.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EndedVault {
    #[serde(skip)]
    pub(crate) vault_dir: PathBuf,
    /// The session was an import's, whose own answer says that it ended.
    #[serde(skip)]
    import: bool,
    pub id: String,
    pub display_name: String,
}

static ENDED: Mutex<Vec<EndedVault>> = Mutex::new(Vec::new());

/// The vault folders whose ended session a thread still lets go of, each with
/// what keeps the vault busy meanwhile: `None` once nobody waits for it
/// ([`leave_behind`]).
static LETTING_GO: LazyLock<Mutex<HashMap<PathBuf, Option<PreparingGuard>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// One thread of [`LETTING_GO`], from before it starts.
struct LettingGo {
    vault_dir: PathBuf,
}

impl LettingGo {
    fn enter(vault_dir: &Path) -> Self {
        let busy = PreparingGuard::enter(vault_dir);
        lock_table(&LETTING_GO).insert(vault_dir.to_path_buf(), Some(busy));
        Self {
            vault_dir: vault_dir.to_path_buf(),
        }
    }
}

impl Drop for LettingGo {
    fn drop(&mut self) {
        let busy = lock_table(&LETTING_GO)
            .get_mut(&self.vault_dir)
            .and_then(Option::take);
        // Whoever waits for this thread finds the vault free.
        drop(busy);
        lock_table(&LETTING_GO).remove(&self.vault_dir);
    }
}

/// The person gave up the data folder of `vaults_dir`, whose drive may hang
/// with the lock file of each vault on it: the threads that let go of its
/// vaults go on by themselves. Only an unlock of one of those vaults still
/// waits for its own.
pub(crate) fn leave_behind(vaults_dir: &Path) {
    let busy: Vec<PreparingGuard> = lock_table(&LETTING_GO)
        .iter_mut()
        .filter(|(dir, _)| dir.starts_with(vaults_dir))
        .filter_map(|(_, busy)| busy.take())
        .collect();
    drop(busy);
}

/// Core ended this vault's session, and its lock goes in a moment.
pub(crate) fn is_letting_go(vault_dir: &Path) -> bool {
    lock_table(&LETTING_GO).contains_key(vault_dir)
}

/// Core ended this vault's session, and no screen asked for it yet.
pub(super) fn is_ended(vault_dir: &Path) -> bool {
    lock_table(&ENDED)
        .iter()
        .any(|ended| ended.vault_dir == vault_dir)
}

/// The vault opens again: its last session is history.
pub(super) fn forget(vault_dir: &Path) {
    lock_table(&ENDED).retain(|ended| ended.vault_dir != vault_dir);
}

fn note(vault_dir: &Path, id: &str, display_name: &str) {
    let import = is_vault_ingest_at(vault_dir);
    let mut ended = lock_table(&ENDED);
    ended.retain(|one| one.vault_dir != vault_dir);
    ended.push(EndedVault {
        vault_dir: vault_dir.to_path_buf(),
        import,
        id: id.to_string(),
        display_name: display_name.to_string(),
    });
}

fn log_lost(id: &str) {
    log_event(LogLevel::Warn, "vault_session_lost", &[("id", id)]);
}

/// End the session open at `vault_dir`, if one is. `anchor` names the one
/// meant when a vault opened again meanwhile must stay open.
pub(super) fn end_session(vault_dir: &Path, anchor: Option<&Arc<StoreAnchor>>) {
    let (entry, letting_go) = {
        let mut sessions = lock_sessions();
        let is_the_one =
            |open: &SessionEntry| anchor.is_none_or(|anchor| Arc::ptr_eq(anchor, &open.anchor));
        if !sessions.get(vault_dir).is_some_and(is_the_one) {
            return;
        }
        let Some(entry) = sessions.remove(vault_dir) else {
            return;
        };
        // Before anyone finds the vault with no session.
        note(vault_dir, &entry.vault_id, &entry.display_name);
        (entry, LettingGo::enter(vault_dir))
    };
    log_lost(&entry.vault_id);
    // With no thread to be had the session goes here, once the work that
    // still holds it lets go.
    let _ = std::thread::Builder::new()
        .name("upriv-end-session".into())
        .spawn(move || {
            let_go(&letting_go.vault_dir, entry);
            drop(letting_go);
        });
}

/// The error of work on an open vault whose folder is not at `vault_dir`. A
/// session still open there ends with it.
pub(crate) fn vault_gone(vault_dir: &Path) -> UprivError {
    let anchor = lock_sessions()
        .get(vault_dir)
        .map(|open| Arc::clone(&open.anchor));
    if let Some(anchor) = anchor {
        if anchor.ensure(true).is_err() {
            end_session(vault_dir, Some(&anchor));
        }
    }
    if is_ended(vault_dir) {
        UprivError::VaultDriveLost
    } else {
        UprivError::VaultNotFound(vault_dir.to_path_buf())
    }
}

/// End `session`, which a close already took out of the table, with the work
/// around it stopped.
pub(crate) fn end_taken_session(session: OpenSession) {
    note(&session.vault_dir, &session.vault_id, &session.display_name);
    log_lost(&session.vault_id);
    drop(session);
}

/// Stop the work around the session, then wait for the work that holds it and
/// drop it: its keys are wiped, its mount and its lock released.
fn let_go(vault_dir: &Path, entry: SessionEntry) {
    {
        let session = entry.session.lock().unwrap_or_else(PoisonError::into_inner);
        if let AttachState::Running(stop) = &session.attach {
            stop.store(true, Ordering::Relaxed);
        }
        if let Some(stop) = &session.blobs_update {
            stop.store(true, Ordering::Relaxed);
        }
    }
    crate::vault::stop_plain_sync(vault_dir);
    let mut held = entry.session;
    loop {
        match Arc::try_unwrap(held) {
            Ok(session) => {
                drop(session);
                return;
            }
            Err(shared) => held = shared,
        }
        std::thread::sleep(LET_GO_POLL);
    }
}

/// Wait until no thread still lets go of the last session of the vault at
/// `vault_dir`. Fails with [`UprivError::VaultBusy`] when the work that holds
/// it does not end.
pub(crate) fn wait_let_go(vault_dir: &Path) -> Result<()> {
    if wait_while(|letting_go| letting_go.contains_key(vault_dir)) {
        Ok(())
    } else {
        Err(UprivError::VaultBusy)
    }
}

/// Wait until the ended sessions under `vaults_dir` keep no vault busy, for as
/// long as [`wait_let_go`] does.
pub(crate) fn wait_all_let_go(vaults_dir: &Path) {
    wait_while(|letting_go| {
        letting_go
            .iter()
            .any(|(dir, busy)| busy.is_some() && dir.starts_with(vaults_dir))
    });
}

/// Wait while `held` says so. False once [`LET_GO_LIMIT`] passed.
fn wait_while(held: impl Fn(&HashMap<PathBuf, Option<PreparingGuard>>) -> bool) -> bool {
    let deadline = Instant::now() + LET_GO_LIMIT;
    while held(&lock_table(&LETTING_GO)) {
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(LET_GO_POLL);
    }
    true
}

/// End every session open under `vaults_dir`. Answers the names of the vaults
/// there whose session core ended, now or before, and no screen asked for
/// yet, which counts as asked.
pub(crate) fn end_sessions_under(vaults_dir: &Path) -> Vec<String> {
    let open: Vec<PathBuf> = lock_sessions()
        .keys()
        .filter(|dir| dir.starts_with(vaults_dir))
        .cloned()
        .collect();
    for vault_dir in open {
        end_session(&vault_dir, None);
    }
    take_noted(|one| one.vault_dir.starts_with(vaults_dir))
        .into_iter()
        .map(|one| one.display_name)
        .collect()
}

/// The ended vaults `asked` picks, which leave the list.
fn take_noted(asked: impl Fn(&EndedVault) -> bool) -> Vec<EndedVault> {
    let mut ended = lock_table(&ENDED);
    let (taken, kept) = std::mem::take(&mut *ended).into_iter().partition(asked);
    *ended = kept;
    taken
}

/// Look whether the drive of every open vault is still there, end each
/// session whose drive went away, and answer the vaults whose session core
/// ended since the last call. A drive that does not answer in time is left
/// for the next call. A vault an import held is not among them: it stays in
/// the list, so each call the import still makes answers why.
pub fn take_ended_vaults() -> Vec<EndedVault> {
    take_ended_under(Path::new(""))
}

/// [`take_ended_vaults`] of the vaults under `folder`.
fn take_ended_under(folder: &Path) -> Vec<EndedVault> {
    let open: Vec<_> = lock_sessions()
        .iter()
        .filter(|(dir, _)| dir.starts_with(folder))
        .map(|(dir, open)| {
            (
                dir.clone(),
                Arc::clone(&open.anchor),
                Arc::downgrade(&open.session),
            )
        })
        .collect();
    for (vault_dir, anchor, session) in open {
        let store = anchor.store().to_path_buf();
        let checked = Arc::clone(&anchor);
        // A session's own: the vault may open again while a look at its last
        // one still waits for the drive.
        let kind = CheckKind::of("store", format!("{:p}", Arc::as_ptr(&anchor)));
        let lost = within_limit(&store, kind, FOLDER_STATUS_CHECK_LIMIT, move || {
            drive_is_lost(&checked, &session)
        });
        if lost == Some(true) {
            end_session(&vault_dir, Some(&anchor));
        }
    }
    take_noted(|one| !one.import && one.vault_dir.starts_with(folder))
}

/// Work that holds the session checks its store itself, so a session in use
/// is not waited for, and neither is one a close took. The look holds the
/// session only where it reads under its lock: a drive that stopped answering
/// must not hold up a close.
fn drive_is_lost(anchor: &StoreAnchor, session: &Weak<Mutex<OpenSession>>) -> bool {
    let Some(held) = session.upgrade() else {
        return anchor.is_lost();
    };
    let session = match held.try_lock() {
        Ok(session) => session,
        Err(TryLockError::Poisoned(_) | TryLockError::WouldBlock) => return anchor.is_lost(),
    };
    let unflushed = session.has_unflushed();
    if anchor.has_handle() {
        drop(session);
        drop(held);
        return anchor.ensure(unflushed).is_err();
    }
    let _ = anchor
        .ensure(unflushed)
        .and_then(|()| anchor.ensure_index());
    anchor.is_lost()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host_fs::HostFsQuery;
    use crate::paths::DataFolder;
    use crate::session::is_vault_open_at;
    use crate::test_support::{
        copy_dir, data_folder_with, dir_bytes, listed_session, quiet_settings, FAST_KDF,
    };
    use crate::vault::{
        close_all_vaults, close_vault, close_vault_auto, close_vault_now, create_vault,
        fs::fs_flush, fs_read_file, fs_write_file, fs_write_range, list_vaults, open_vault,
    };

    const PW: &[u8] = b"pass-word-ok";

    /// The data folder `root` with the vault `notes` open, on a drive that can
    /// go away: its `.upriv` moves aside, and something else takes its path.
    /// Windows renames no folder that has a file open inside, so there the
    /// `.upriv` is a junction, which does move.
    struct Drive {
        _tmp: tempfile::TempDir,
        root: DataFolder,
        vault_dir: PathBuf,
    }

    /// What is at the path of the data folder once its drive went away.
    #[derive(Debug, Clone, Copy)]
    enum Took {
        /// The drive again, with the vault as it was before its last save.
        AnOlderCopy,
        /// The drive again, with the vault as its last save left it.
        TheSameFiles,
        /// Another drive, whose vault has the same id.
        AnotherVault,
        /// A mount point with nothing in it.
        Nothing,
    }

    const EVERY: [Took; 4] = [
        Took::AnOlderCopy,
        Took::TheSameFiles,
        Took::AnotherVault,
        Took::Nothing,
    ];

    impl Drive {
        fn new() -> Self {
            let (tmp, root) = data_folder_with(&[]);
            #[cfg(windows)]
            {
                let (upriv, drive) = (root.root().join(".upriv"), root.root().join("drive"));
                std::fs::rename(&upriv, &drive).unwrap();
                crate::test_support::make_junction(&upriv, &drive);
            }
            let vault_dir = root.vault_dir("notes").unwrap();
            create_vault(&root, quiet_settings("notes", "Notes"), PW, FAST_KDF).unwrap();
            open_vault(&root, "notes", PW).unwrap();
            fs_write_file(&root, "notes", "/kept.txt", b"in the older copy").unwrap();
            close_vault(&root, "notes").unwrap();
            let drive = Self {
                _tmp: tmp,
                root,
                vault_dir,
            };
            copy_dir(&drive.upriv(), &drive.beside("older"));
            open_vault(&drive.root, "notes", PW).unwrap();
            fs_write_file(&drive.root, "notes", "/saved.txt", b"saved").unwrap();
            drive
        }

        fn upriv(&self) -> PathBuf {
            self.root.root().join(".upriv")
        }

        fn beside(&self, name: &str) -> PathBuf {
            self.root.root().join(name)
        }

        /// The drive goes, and `took` is at its path. Answers what is there.
        fn swap(&self, took: Took) -> std::collections::BTreeMap<PathBuf, Vec<u8>> {
            let away = self.beside("away");
            match took {
                Took::AnOlderCopy | Took::Nothing => {}
                Took::TheSameFiles => {
                    copy_dir(&self.upriv(), &self.beside("same"));
                    let _ = std::fs::remove_dir_all(self.beside("same/runtime"));
                }
                Took::AnotherVault => {
                    let (_tmp, other) = data_folder_with(&[]);
                    create_vault(&other, quiet_settings("notes", "Notes"), PW, FAST_KDF).unwrap();
                    copy_dir(&other.root().join(".upriv"), &self.beside("other"));
                }
            }
            std::fs::rename(self.upriv(), &away).unwrap();
            let from = match took {
                Took::AnOlderCopy => Some("older"),
                Took::TheSameFiles => Some("same"),
                Took::AnotherVault => Some("other"),
                Took::Nothing => None,
            };
            if let Some(from) = from {
                copy_dir(&self.beside(from), &self.upriv());
            }
            dir_bytes(self.root.root())
        }

        /// The session ended, once told, and nothing on the disk changed.
        fn assert_ended(
            &self,
            took: Took,
            what: &str,
            before: &std::collections::BTreeMap<PathBuf, Vec<u8>>,
        ) {
            assert!(!is_vault_open_at(&self.vault_dir), "{took:?}, {what}");
            wait_let_go(&self.vault_dir).unwrap();
            let told = take_ended_under(self.root.root());
            assert_eq!(told.len(), 1, "{took:?}, {what}");
            assert_eq!(told[0].id, "notes");
            assert_eq!(told[0].display_name, "Notes");
            assert!(take_ended_under(self.root.root()).is_empty(), "told once");
            // The lock of the session that ended goes with it.
            let without_lock = |files: &std::collections::BTreeMap<PathBuf, Vec<u8>>| {
                let mut files = files.clone();
                files.retain(|path, _| !path.ends_with("runtime/notes.lock"));
                files
            };
            let after = without_lock(&dir_bytes(self.root.root()));
            let before = without_lock(before);
            assert!(after.keys().eq(before.keys()), "{took:?}, {what}");
            for (path, bytes) in &after {
                assert_eq!(Some(bytes), before.get(path), "{took:?}, {what}: {path:?}");
            }
        }
    }

    /// A range write waits for its seal: bytes written and not yet named.
    fn unsaved_edit(drive: &Drive) {
        fs_write_range(&drive.root, "notes", "/saved.txt", 0, b"SAVED").unwrap();
    }

    #[test]
    fn a_save_after_the_drive_went_away_ends_the_session_and_changes_nothing() {
        for took in EVERY {
            for edited in [false, true] {
                let drive = Drive::new();
                if edited {
                    unsaved_edit(&drive);
                }
                let there = drive.swap(took);
                let saved = fs_write_file(&drive.root, "notes", "/new.txt", b"new");
                assert!(
                    matches!(saved, Err(UprivError::VaultDriveLost)),
                    "{took:?}: {saved:?}"
                );
                // Until the screen is told, every call says why.
                assert!(matches!(
                    fs_read_file(&drive.root, "notes", "/saved.txt"),
                    Err(UprivError::VaultDriveLost)
                ));
                drive.assert_ended(took, "save", &there);
                assert!(!matches!(
                    fs_read_file(&drive.root, "notes", "/saved.txt"),
                    Err(UprivError::VaultDriveLost)
                ));
            }
        }
    }

    #[test]
    fn a_close_after_the_drive_went_away_ends_the_session_and_changes_nothing() {
        type Close = fn(&DataFolder) -> Result<()>;
        let closes: [(&str, Close); 4] = [
            ("lock", |root| close_vault(root, "notes").map(drop)),
            ("auto-close", |root| {
                close_vault_auto(root, "notes").map(drop)
            }),
            ("close now", |root| close_vault_now(root, "notes").map(drop)),
            ("flush", |root| fs_flush(root, "notes").map(drop)),
        ];
        for took in EVERY {
            for (what, close) in closes {
                let drive = Drive::new();
                unsaved_edit(&drive);
                let there = drive.swap(took);
                let closed = close(&drive.root);
                assert!(
                    matches!(closed, Err(UprivError::VaultDriveLost)),
                    "{took:?}, {what}: {closed:?}"
                );
                drive.assert_ended(took, what, &there);
            }
        }
    }

    #[test]
    fn a_quit_after_the_drive_went_away_ends_the_session_and_changes_nothing() {
        for took in EVERY {
            let drive = Drive::new();
            unsaved_edit(&drive);
            let there = drive.swap(took);
            assert_eq!(close_all_vaults(&drive.root).unwrap(), ["notes"]);
            drive.assert_ended(took, "quit", &there);
        }
    }

    #[test]
    fn a_look_ends_a_session_nobody_uses_and_leaves_the_others() {
        for took in EVERY {
            let drive = Drive::new();
            assert!(take_ended_under(drive.root.root()).is_empty());
            assert!(is_vault_open_at(&drive.vault_dir));
            drive.swap(took);
            let told = take_ended_under(drive.root.root());
            assert_eq!(told.len(), 1, "{took:?}");
            assert!(!is_vault_open_at(&drive.vault_dir));
        }
    }

    /// The import's own answer says what happened, so the screen is not told
    /// a second time, and nothing the import still asks reads as a vault that
    /// is only closed.
    #[test]
    fn a_vault_an_import_held_is_left_to_the_import_to_tell() {
        let drive = Drive::new();
        close_vault(&drive.root, "notes").unwrap();
        crate::vault::open_import_session(&drive.root, "notes", PW).unwrap();
        drive.swap(Took::Nothing);
        assert!(take_ended_under(drive.root.root()).is_empty());
        assert!(!is_vault_open_at(&drive.vault_dir));
        assert!(matches!(
            fs_write_file(&drive.root, "notes", "/new.txt", b"new"),
            Err(UprivError::VaultDriveLost)
        ));
        assert!(take_ended_under(drive.root.root()).is_empty());
        assert_eq!(end_sessions_under(drive.root.root()), ["Notes"]);
    }

    /// The drive is back with everything the last save left: the vault opens,
    /// as after a crash, and holds that save.
    #[test]
    fn the_vault_opens_again_once_its_drive_is_back() {
        let drive = Drive::new();
        unsaved_edit(&drive);
        drive.swap(Took::AnOlderCopy);
        fs_write_file(&drive.root, "notes", "/new.txt", b"new").unwrap_err();
        std::fs::rename(drive.upriv(), drive.beside("the-other")).unwrap();
        std::fs::rename(drive.beside("away"), drive.upriv()).unwrap();

        open_vault(&drive.root, "notes", PW).unwrap();
        assert!(
            take_ended_under(drive.root.root()).is_empty(),
            "a vault that is open again did not end"
        );
        let read = |path: &str| fs_read_file(&drive.root, "notes", path).unwrap();
        assert_eq!(read("/saved.txt"), b"saved");
        assert_eq!(read("/kept.txt"), b"in the older copy");
        close_vault(&drive.root, "notes").unwrap();
        assert_eq!(list_vaults(&drive.root).unwrap()[0].session, None);
        assert!(drive.vault_dir.host_is_dir());
    }

    /// Work that holds the session when it ends keeps the vault busy, and an
    /// unlock waits for it. The list says how the vault ended meanwhile.
    #[test]
    fn an_unlock_waits_for_the_work_that_still_holds_the_lost_session() {
        let drive = Drive::new();
        let held = Arc::clone(&lock_sessions().get(&drive.vault_dir).unwrap().session);
        drive.swap(Took::TheSameFiles);
        fs_write_file(&drive.root, "notes", "/new.txt", b"new").unwrap_err();
        assert_eq!(
            listed_session(&drive.root, "notes"),
            Some("unclean_close"),
            "while its lock is still held"
        );
        let release = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(200));
            drop(held);
        });
        open_vault(&drive.root, "notes", PW).unwrap();
        assert!(release.is_finished());
        release.join().unwrap();
        close_vault(&drive.root, "notes").unwrap();
    }
}
