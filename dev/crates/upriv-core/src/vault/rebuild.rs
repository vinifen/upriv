//! Rebuild a closed vault from what its blobs carry: the header from their
//! key copies, the tree from their recovery records and the vault's backup
//! zips. One job, `vault_rebuild`, offered from a failed unlock; it keeps the
//! password.
//!
//! | What is lost | What the unlock answers | What the rebuild does |
//! |---|---|---|
//! | Both index files | `vault_index_unreadable` | The tree is built from the records and the backups. |
//! | Both header files, damaged ones and ones older than the blobs too | `vault_header_unreadable` | The header is read back from the key copies; when an index opens with it, that is all. |
//! | Both | `vault_header_unreadable` | The header first, then the tree. |
//!
//! - A pending password change settles first, as at an open
//!   ([`settle_pending`]).
//! - A header and an index that open together leave nothing to rebuild
//!   ([`UprivError::VaultRebuildNotNeeded`]): a rebuild would lose what only
//!   that index holds.
//! - Before the tree step, a header older than one blob's key copy is not
//!   used: when the password opens that key copy, the header is read back
//!   from the key copies first; otherwise the password is an earlier one of
//!   this vault ([`UprivError::PasswordOutdated`]).
//! - The copy from before: after any header step and before the tree step, a
//!   pinned backup of `store/` as it is ([`copy_before_rebuild`]), kept until the
//!   person deletes it. When it does not fit, or fails, the rebuild goes on
//!   without it, and the result says why.
//! - The tree: each blob is named by the newer of its own record and the
//!   newest backup that names it, and the tree is sealed. No blob is moved,
//!   rewritten, or deleted, and no header or index file the rebuild replaces
//!   is overwritten: they are what failed. A blob nothing names, or whose
//!   path a newer file took, stays in `data/`, and the next open moves it to
//!   `unclaimed/`.
//! - The rebuild takes out and erases nothing. In a mode that overwrites,
//!   every file of the tree it seals joins the rewritten list, and the
//!   positions list it writes after the seal marks each one `old`; in Don't
//!   overwrite that list marks none.
//!
//! A rebuilt file holds the data its record or backup names: the file as the
//! close of the last session that wrote it left it, or as the seal that made
//! it. A part that does not open marks the file on its first read.
//!
//! A job the person can stop until its seal, which refuses a stop
//! ([`Job::final_step`]). A stop leaves the store as the steps before it left
//! it: a header read back stays, and so does the copy.

use std::path::Path;

use serde::Serialize;

use crate::error::{Result, UprivError};
use crate::logging::{log_event, LogLevel};
use crate::paths::DataFolder;
use crate::session::{with_unlock_lock, Job, JobKind};
use crate::store::{
    count_unnamed, flush_index_parts, index_file_hash, index_logical_hash, open_index_under,
    refuse_header_behind_files, restore_header, save_header, Kek, Keyring, RebuildSources,
    StoreAnchor, Unlock, VaultHeader, VaultIndex, VaultStorage,
};

use super::backup::{copy_before_rebuild, BackupSkip, CopyBefore};
use super::closed_store::{
    hide_sizes_setting, lock_closed_vault, spans_overwritten_save, unlock_counted, ClosedStore,
};
use super::header_commit::{commit_header, next_generation, record_commit, CommitRecord};
use super::password_change::{settle_pending, SettledPending};
use super::persistence::{record_store_rewritten, recorded_files_bytes};
use super::release::overwrite_mode;
use super::wipe::PreviousCopies;

/// What a rebuild put back.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultRebuild {
    /// The header was read back from the blobs' key copies.
    pub header_restored: bool,
    /// The tree was built again from the records and the backups. False when
    /// the header alone was lost and an index opened with it.
    pub tree_rebuilt: bool,
    /// Files placed in the tree.
    pub files: u64,
    /// Blobs left for the next open to move to `unclaimed/` for review: one
    /// nothing names, or whose path a newer file took, and a copy a sync tool
    /// made beside one.
    pub unclaimed: u64,
    /// The copy of `store/` written before the tree step, by its file name.
    pub copy: Option<String>,
    /// Why no copy was written before the tree step.
    pub copy_skipped: Option<BackupSkip>,
    /// The rebuilt tree holds the default storage value, and `vault_settings.toml`
    /// said another: plain text is off until the Storage change turns it on.
    pub storage_reset: bool,
}

/// Rebuild the closed vault `vault_id` from its blobs, as the job `job_id`.
pub fn rebuild_vault(
    root: &DataFolder,
    vault_id: &str,
    password: &[u8],
    job_id: &str,
) -> Result<VaultRebuild> {
    Job::run(job_id, JobKind::Rebuild, Some(vault_id), |job| {
        lock_closed_vault(root, vault_id, |vault_dir| {
            let start = with_unlock_lock(|| {
                unlock_counted(vault_dir, password, |unlocked| {
                    start(vault_dir, vault_id, password, unlocked)
                })
            })?;
            match start {
                Start::Done(store) => finish_header_only(*store),
                Start::Tree(tree) => tree_step(root, vault_dir, vault_id, *tree, job),
            }
        })
    })
}

/// Where the rebuild goes once the password opened what it could.
enum Start {
    /// The header was read back from the key copies, and an index opened
    /// with it: written with that index, nothing else to do.
    Done(Box<ClosedStore>),
    /// The tree is lost: built again under these keys.
    Tree(Box<TreeStart>),
}

impl Start {
    fn tree(header: VaultHeader, keys: Keyring, kek: Kek, from: HeaderFrom) -> Self {
        Self::Tree(Box::new(TreeStart {
            header,
            keys,
            _kek: kek,
            from,
        }))
    }
}

/// The header a tree step seals under.
struct TreeStart {
    header: VaultHeader,
    keys: Keyring,
    /// Kept in RAM with the keys until the job ends, then wiped.
    _kek: Kek,
    /// How the header came: unless it is the one on disk, its four writes
    /// come with the tree.
    from: HeaderFrom,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum HeaderFrom {
    /// The header file that opened.
    Disk,
    /// Read back from the key copies.
    KeyCopies,
    /// A pending password change settled forward.
    SettledChange,
}

/// Decide the rebuild from what the password opened, by the table of the
/// module documentation.
fn start(
    vault_dir: &Path,
    vault_id: &str,
    password: &[u8],
    unlocked: Result<Unlock>,
) -> Result<Start> {
    let store_dir = vault_dir.join(crate::paths::STORE_DIR_NAME);
    match unlocked {
        Ok(Unlock::Steady(_)) => Err(UprivError::VaultRebuildNotNeeded),
        Ok(Unlock::Pending(pending)) => match settle_pending(vault_dir, vault_id, pending)? {
            SettledPending::Settled(_) => Err(UprivError::VaultRebuildNotNeeded),
            SettledPending::IndexLost(pending) => {
                let crate::store::OpenedHeader { header, keys, kek } = *pending;
                let generation = next_generation(&store_dir, &header)?;
                let keys = keys
                    .draft()
                    .seal(generation, keys.block().kdf.clone(), &kek)?;
                let header = VaultHeader {
                    change: None,
                    top: keys.block().clone(),
                    ..header
                };
                Ok(Start::tree(header, keys, kek, HeaderFrom::SettledChange))
            }
        },
        Ok(Unlock::IndexLost(lost)) => {
            match refuse_header_behind_files(&store_dir, &lost, password) {
                Ok(()) => Ok(Start::tree(
                    lost.header,
                    lost.keys,
                    lost.kek,
                    HeaderFrom::Disk,
                )),
                // A tree sealed under it would shut the newer files out.
                Err(UprivError::VaultHeaderUnreadable) => {
                    from_key_copies(vault_dir, vault_id, password)
                }
                Err(error) => Err(error),
            }
        }
        Err(UprivError::VaultHeaderUnreadable) => from_key_copies(vault_dir, vault_id, password),
        Err(error) => Err(error),
    }
}

/// The header read back from the key copies; then the open is tried again
/// with it, since an index that is still there opens under its block.
fn from_key_copies(vault_dir: &Path, vault_id: &str, password: &[u8]) -> Result<Start> {
    let store_dir = vault_dir.join(crate::paths::STORE_DIR_NAME);
    let restored = restore_header(&store_dir, password)?;
    log_event(
        LogLevel::Warn,
        "vault_header_restored_from_key_copies",
        &[("id", vault_id)],
    );
    match open_index_under(&store_dir, &restored.keys) {
        Ok(index) => Ok(Start::Done(Box::new(ClosedStore::new(
            vault_dir,
            vault_id,
            restored.header,
            restored.keys,
            restored.kek,
            index,
            None,
        )))),
        Err(_) => Ok(Start::tree(
            restored.header,
            restored.keys,
            restored.kek,
            HeaderFrom::KeyCopies,
        )),
    }
}

/// The header read back, with the index that opened under it: the four
/// writes commit both, with the pass due, and the positions list follows
/// ([`write_positions`]).
fn finish_header_only(mut store: ClosedStore) -> Result<VaultRebuild> {
    let overwrites = note_rewritten(&store.vault_dir, &mut store.index);
    let committed = commit_header(
        &store.anchor,
        &store.vault_id,
        &store.header,
        &store.keys,
        &mut store.index,
        CommitRecord::Rewritten,
        PreviousCopies::Keep,
    )?;
    write_positions(
        &store.vault_dir,
        &store.vault_id,
        &store.index,
        committed.index_hash,
        overwrites,
    );
    log_event(
        LogLevel::Warn,
        "vault_rebuilt",
        &[("id", store.vault_id.as_str()), ("tree", "kept")],
    );
    Ok(VaultRebuild {
        header_restored: true,
        tree_rebuilt: false,
        files: store
            .index
            .nodes()
            .iter()
            .filter(|node| node.as_file().is_some())
            .count() as u64,
        unclaimed: 0,
        copy: None,
        copy_skipped: None,
        storage_reset: false,
    })
}

/// The tree step: the header written first when it is not on disk, so the
/// copy from before reads it; the copy; the tree from the records and the
/// backups; then the seal, with the header's four writes when it was
/// rewritten.
fn tree_step(
    root: &DataFolder,
    vault_dir: &Path,
    vault_id: &str,
    tree: TreeStart,
    job: &Job,
) -> Result<VaultRebuild> {
    let store_dir = vault_dir.join(crate::paths::STORE_DIR_NAME);
    let anchor = StoreAnchor::open(&store_dir);
    let rewritten = tree.from != HeaderFrom::Disk;
    if rewritten {
        save_header(&store_dir, &tree.header)?;
        record_commit(vault_dir, vault_id, CommitRecord::Hash, None);
        if tree.from == HeaderFrom::SettledChange {
            super::password_change::record_password_changed(vault_dir, vault_id);
        }
    }
    job.ensure_running()?;
    let (copy, copy_skipped) = match copy_before_rebuild(root, vault_id, job)? {
        CopyBefore::Written(zip) => (
            zip.file_name()
                .and_then(|name| name.to_str())
                .map(str::to_string),
            None,
        ),
        CopyBefore::Skipped(reason) => (None, Some(reason)),
    };
    let backup_zips = || super::backup::every_backup_zip_newest_first(vault_dir);
    let sources = RebuildSources {
        keys: &tree.keys,
        backup_zips: &backup_zips,
    };
    let mut rebuilt =
        crate::store::rebuild_tree(&store_dir, &sources, &mut || job.ensure_running())?;
    // A file a backup named may sit on a key the header no longer holds:
    // such a chunk has none, and reads as damaged.
    rebuilt.index.drop_keys(|id| tree.keys.contains(id));
    rebuilt.index.hide_sizes = hide_sizes_setting(vault_dir);
    // At least the save count whose dead spans the last close overwrote; the
    // seal counts one more, so the next unlock never takes this tree for the
    // one that close sealed.
    if let Some(save) = spans_overwritten_save(vault_dir) {
        rebuilt.index.saves = rebuilt.index.saves.max(save);
    }
    let overwrites = note_rewritten(vault_dir, &mut rebuilt.index);
    job.final_step()?;
    let index_hash = if rewritten {
        commit_header(
            &anchor,
            vault_id,
            &tree.header,
            &tree.keys,
            &mut rebuilt.index,
            CommitRecord::Hash,
            PreviousCopies::Keep,
        )?
        .index_hash
    } else {
        let (sealed, _) = flush_index_parts(
            &anchor,
            &tree.keys,
            &mut rebuilt.index,
            PreviousCopies::Keep,
        )?;
        index_file_hash(&sealed)
    };
    write_positions(vault_dir, vault_id, &rebuilt.index, index_hash, overwrites);
    record_rebuild(vault_dir, vault_id, &rebuilt.index, &tree.keys);
    let storage_reset = reset_storage_copy(vault_dir, vault_id);
    let counts = [
        ("files", rebuilt.placed),
        ("from_backups", rebuilt.from_backups),
        ("left", rebuilt.left),
        ("unnamed", rebuilt.unnamed),
        ("empties", rebuilt.empties),
    ]
    .map(|(field, count)| (field, count.to_string()));
    let mut fields = vec![("id", vault_id)];
    fields.extend(counts.iter().map(|(field, count)| (*field, count.as_str())));
    if let Some(reason) = copy_skipped {
        fields.push(("copy_skipped", reason.as_str()));
    }
    log_event(LogLevel::Warn, "vault_rebuilt", &fields);
    Ok(VaultRebuild {
        header_restored: tree.from == HeaderFrom::KeyCopies,
        tree_rebuilt: true,
        files: rebuilt.placed as u64,
        unclaimed: count_unnamed(&store_dir, &tree.keys, &rebuilt.index) as u64,
        copy,
        copy_skipped,
        storage_reset,
    })
}

/// In a mode that overwrites, every file of the tree `index` the rebuild
/// seals joins the rewritten list: the session before the loss may have
/// left pieces in its blobs that no record names, so the next normal close
/// overwrites each one's dead spans. True in such a mode. The vault's
/// Overwriting mode is read now.
fn note_rewritten(vault_dir: &Path, index: &mut VaultIndex) -> bool {
    let overwrites = overwrite_mode(vault_dir).overwrites();
    if overwrites {
        index.note_all_rewritten();
    }
    overwrites
}

/// Write the positions list of the tree `index` the rebuild sealed, whose
/// index file's hash is `index_hash`, beside it: in a mode that overwrites
/// (`overwrites`), every file is `old`. The rebuild takes out and erases
/// nothing, so this is all it writes outside the store's files.
fn write_positions(
    vault_dir: &Path,
    vault_id: &str,
    index: &VaultIndex,
    index_hash: String,
    overwrites: bool,
) {
    let store = vault_dir.join(crate::paths::STORE_DIR_NAME);
    super::positions::write_after_job(&store, vault_id, index, index_hash, overwrites);
}

/// A rebuilt tree holds the default storage value, so the copy in
/// `vault_settings.toml` follows before the open that comes after: a plain-text
/// vault opens encrypted until the Storage change turns plain text on again.
/// True when the copy was not the default. A copy that cannot be written
/// disagrees with the tree, and that open resets it.
fn reset_storage_copy(vault_dir: &Path, vault_id: &str) -> bool {
    let Ok(mut settings) = crate::settings::load_vault_settings(vault_dir) else {
        return false;
    };
    let storage_reset = !settings.storage.is_default();
    let confirm_reset = !settings.unlocked_folder.confirm_changes;
    if !storage_reset && !confirm_reset {
        return false;
    }
    settings.storage = VaultStorage::default();
    settings.unlocked_folder.confirm_changes = true;
    if crate::settings::save_vault_settings(vault_dir, &settings).is_err() {
        log_event(
            LogLevel::Warn,
            "vault_storage_copy_kept",
            &[("id", vault_id)],
        );
    }
    storage_reset
}

/// The store's new hash, so the list does not read the rebuild as a crash,
/// with the rebuilt tree `index` under `keys` and what it holds: no zip
/// written before counts as the store as it is. The tree is sealed by then,
/// so a failure here is logged, not returned.
fn record_rebuild(vault_dir: &Path, vault_id: &str, index: &VaultIndex, keys: &Keyring) {
    let store = vault_dir.join(crate::paths::STORE_DIR_NAME);
    let recorded = crate::settings::load_vault_settings(vault_dir).and_then(|settings| {
        let hash = crate::store::content_hash_hex(&store)?;
        record_store_rewritten(
            vault_dir,
            vault_id,
            &settings.vault.display_name,
            &hash,
            Some(index_logical_hash(index, keys)),
            Some(recorded_files_bytes(
                super::files_bytes(index),
                settings.security.hide_sizes,
            )),
        )
    });
    if recorded.is_err() {
        log_event(
            LogLevel::Warn,
            "vault_rebuild_unrecorded",
            &[("id", vault_id)],
        );
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;
    use crate::host_fs::HostFsQuery;
    use crate::session::stop_job;
    use crate::store::{
        open_store, VaultHeader, ARGON2_LANES, CHUNK_SIZE, DATA_DIR_NAME, INDEX_COPY_FILE_NAME,
        INDEX_DIR_NAME, INDEX_FILE_NAME, KEY_COPY_LEN,
    };
    use crate::test_support::{
        backup_rows, data_folder_with, listed_session, test_job_id, FAST_KDF, OTHER_KDF,
    };
    use crate::vault::fs::fs_full_tree;
    use crate::vault::{
        change_vault_kdf, change_vault_password, close_vault, create_vault, fs_delete, fs_mkdir,
        fs_read_file, fs_unclaimed_list, fs_unclaimed_put_back, fs_write_file, list_backups,
        open_vault,
    };

    const PW: &[u8] = b"pass-word-ok";
    const NEXT: &[u8] = b"next-pass-ok";

    fn sample_settings(id: &str, name: &str) -> crate::settings::VaultSettings {
        toml::from_str(&format!(
            r#"
[vault]
id = "{id}"
display_name = "{name}"
order = 1
[storage]
mode = "encrypted"
"#
        ))
        .expect("settings")
    }

    fn notes() -> (tempfile::TempDir, DataFolder) {
        let (tmp, root) = data_folder_with(&[]);
        create_vault(&root, sample_settings("notes", "Notes"), PW, FAST_KDF).unwrap();
        (tmp, root)
    }

    /// `notes` holding `a.txt`, closed.
    fn notes_with_a_file() -> (tempfile::TempDir, DataFolder) {
        let (tmp, root) = notes();
        open_vault(&root, "notes", PW).unwrap();
        fs_write_file(&root, "notes", "/a.txt", b"kept").unwrap();
        close_vault(&root, "notes").unwrap();
        (tmp, root)
    }

    fn store(root: &DataFolder) -> PathBuf {
        root.vault_dir("notes")
            .unwrap()
            .join(crate::paths::STORE_DIR_NAME)
    }

    /// Both index files replaced by bytes that do not open.
    fn lose_index(root: &DataFolder) {
        let index = store(root).join(INDEX_DIR_NAME);
        crate::host_fs::write(index.join(INDEX_FILE_NAME), b"torn primary").unwrap();
        crate::host_fs::write(index.join(INDEX_COPY_FILE_NAME), b"torn copy").unwrap();
    }

    /// Both header files gone.
    fn lose_header(root: &DataFolder) {
        crate::host_fs::remove_file(VaultHeader::path(store(root))).unwrap();
        crate::host_fs::remove_file(VaultHeader::copy_path(store(root))).unwrap();
    }

    /// The bytes of both header files.
    fn header_files(root: &DataFolder) -> [Vec<u8>; 2] {
        [
            crate::host_fs::read(VaultHeader::path(store(root))).unwrap(),
            crate::host_fs::read(VaultHeader::copy_path(store(root))).unwrap(),
        ]
    }

    fn blob_of(root: &DataFolder, path: &str) -> PathBuf {
        let opened = open_store(store(root), PW).unwrap();
        let (file_id, _, _) = opened.index.find(path).unwrap().as_file().unwrap();
        crate::store::blob_path(store(root), file_id).unwrap()
    }

    fn rebuild_now(root: &DataFolder, password: &[u8]) -> Result<VaultRebuild> {
        rebuild_vault(root, "notes", password, &test_job_id())
    }

    fn pinned(root: &DataFolder) -> usize {
        list_backups(root, "notes")
            .unwrap()
            .iter()
            .filter(|backup| backup.pinned)
            .count()
    }

    fn reads(root: &DataFolder, password: &[u8], path: &str, body: &[u8]) {
        open_vault(root, "notes", password).unwrap();
        assert_eq!(fs_read_file(root, "notes", path).unwrap(), body);
        close_vault(root, "notes").unwrap();
    }

    #[test]
    fn a_lost_index_is_rebuilt_from_the_records_of_its_blobs() {
        let (_tmp, root) = notes();
        open_vault(&root, "notes", PW).unwrap();
        fs_mkdir(&root, "notes", "/docs").unwrap();
        fs_mkdir(&root, "notes", "/docs/deep").unwrap();
        fs_mkdir(&root, "notes", "/empty").unwrap();
        let big: Vec<u8> = (0..CHUNK_SIZE as usize * 2 + 7).map(|n| n as u8).collect();
        fs_write_file(&root, "notes", "/docs/a.txt", b"first").unwrap();
        fs_write_file(&root, "notes", "/docs/deep/big.bin", &big).unwrap();
        fs_write_file(&root, "notes", "/b.txt", b"second").unwrap();
        close_vault(&root, "notes").unwrap();
        let pinned_before = pinned(&root);
        lose_index(&root);

        assert!(matches!(
            open_vault(&root, "notes", PW),
            Err(UprivError::VaultIndexUnreadable { .. })
        ));
        let rebuilt = rebuild_now(&root, PW).unwrap();
        assert!(rebuilt.tree_rebuilt);
        assert!(!rebuilt.header_restored);
        assert_eq!(rebuilt.unclaimed, 0);
        assert!(rebuilt.files >= 3);
        assert!(rebuilt.copy.is_some());
        assert_eq!(
            pinned(&root),
            pinned_before + 1,
            "the copy from before is pinned"
        );

        open_vault(&root, "notes", PW).unwrap();
        assert_eq!(
            fs_read_file(&root, "notes", "/docs/a.txt").unwrap(),
            b"first"
        );
        assert_eq!(
            fs_read_file(&root, "notes", "/docs/deep/big.bin").unwrap(),
            big
        );
        assert_eq!(fs_read_file(&root, "notes", "/b.txt").unwrap(), b"second");
        let tree = fs_full_tree(&root, "notes").unwrap();
        let top = tree.children.unwrap_or_default();
        assert!(top.iter().any(|child| child.name == "docs"));
        assert!(fs_unclaimed_list(&root, "notes").unwrap().is_empty());
        close_vault(&root, "notes").unwrap();
    }

    /// The names of the top folder of `notes`, opened with `PW`.
    fn top_names(root: &DataFolder) -> Vec<String> {
        open_vault(root, "notes", PW).unwrap();
        let tree = fs_full_tree(root, "notes").unwrap();
        close_vault(root, "notes").unwrap();
        tree.children
            .unwrap_or_default()
            .into_iter()
            .map(|child| child.name)
            .collect()
    }

    /// `notes` with an empty folder, an empty file, and `a.txt`, closed, and
    /// its index lost. Its close writes a backup when `backups` is true.
    fn empties_then_lost_index(backups: bool) -> (tempfile::TempDir, DataFolder) {
        let (tmp, root) = data_folder_with(&[]);
        let mut settings = sample_settings("notes", "Notes");
        settings.backup.enabled = backups;
        create_vault(&root, settings, PW, FAST_KDF).unwrap();
        open_vault(&root, "notes", PW).unwrap();
        fs_mkdir(&root, "notes", "/empty").unwrap();
        fs_mkdir(&root, "notes", "/empty/inner").unwrap();
        fs_write_file(&root, "notes", "/zero.txt", b"").unwrap();
        fs_write_file(&root, "notes", "/a.txt", b"kept").unwrap();
        close_vault(&root, "notes").unwrap();
        lose_index(&root);
        (tmp, root)
    }

    #[test]
    fn folders_and_empty_files_come_back_from_the_newest_backup() {
        let (_tmp, root) = empties_then_lost_index(true);

        rebuild_now(&root, PW).unwrap();

        let names = top_names(&root);
        for name in ["a.txt", "empty", "zero.txt"] {
            assert!(
                names.iter().any(|found| found == name),
                "{name} in {names:?}"
            );
        }
        open_vault(&root, "notes", PW).unwrap();
        assert_eq!(fs_read_file(&root, "notes", "/zero.txt").unwrap(), b"");
        let tree = fs_full_tree(&root, "notes").unwrap();
        let empty = tree
            .children
            .unwrap_or_default()
            .into_iter()
            .find(|child| child.name == "empty")
            .unwrap();
        let inner: Vec<String> = empty
            .children
            .unwrap_or_default()
            .into_iter()
            .map(|child| child.name)
            .collect();
        assert_eq!(inner, ["inner"]);
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn with_no_backup_only_the_files_with_data_come_back() {
        let (_tmp, root) = empties_then_lost_index(false);

        rebuild_now(&root, PW).unwrap();

        assert_eq!(top_names(&root), ["a.txt"]);
    }

    /// The rebuilt tree is encrypted; the copy follows it, so the open after
    /// the rebuild agrees and writes no plain text.
    #[test]
    fn a_rebuilt_tree_of_a_plain_text_vault_is_encrypted_and_its_copy_follows() {
        use crate::store::{VaultPlainFiles, VaultStorageMode};
        let (_tmp, root) = data_folder_with(&[]);
        let mut settings = sample_settings("notes", "Notes");
        settings.storage = VaultStorage {
            mode: VaultStorageMode::PlainText,
            plain_files: VaultPlainFiles::Whole,
        };
        create_vault(&root, settings, PW, FAST_KDF).unwrap();
        lose_index(&root);

        let rebuilt = rebuild_now(&root, PW).unwrap();
        assert!(rebuilt.tree_rebuilt);
        assert!(rebuilt.storage_reset);
        assert_eq!(
            open_store(store(&root), PW).unwrap().index.storage,
            VaultStorage::default()
        );
        let dir = root.vault_dir("notes").unwrap();
        let copy = crate::settings::load_vault_settings(&dir).unwrap().storage;
        assert_eq!(copy, VaultStorage::default());
        let opened = open_vault(&root, "notes", PW).unwrap();
        assert_eq!(opened.storage_reset, None);
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_rebuilt_tree_of_an_encrypted_vault_resets_nothing() {
        let (_tmp, root) = notes_with_a_file();
        lose_index(&root);
        assert!(!rebuild_now(&root, PW).unwrap().storage_reset);
    }

    /// A vault that hides its sizes is rebuilt from its padded records: each
    /// file comes back with the filler its blob has, and the tree it seals is
    /// padded too.
    #[test]
    fn a_padded_blob_is_named_from_its_padded_record() {
        let (_tmp, root) = notes_with_a_file();
        let before = open_store(store(&root), PW).unwrap();
        let node = before.index.find("a.txt").unwrap().clone();
        assert!(node.filler_at.is_some());
        let blob = blob_of(&root, "a.txt");
        let bytes = crate::host_fs::read(&blob).unwrap();
        lose_index(&root);

        rebuild_now(&root, PW).unwrap();
        let after = open_store(store(&root), PW).unwrap();
        let rebuilt = after.index.find("a.txt").unwrap();
        assert_eq!(rebuilt.filler_at, node.filler_at);
        assert_eq!(rebuilt.chunk_offsets(), node.chunk_offsets());
        assert_eq!(crate::host_fs::read(&blob).unwrap(), bytes, "no blob moves");
        for name in [INDEX_FILE_NAME, INDEX_COPY_FILE_NAME] {
            let index = store(&root).join(INDEX_DIR_NAME).join(name);
            let len = crate::host_fs::metadata(&index).unwrap().len();
            assert_eq!(crate::store::padme(len), len, "{name}");
        }
        reads(&root, PW, "/a.txt", b"kept");
    }

    #[test]
    fn a_lost_index_lists_as_not_locked_normally_until_it_is_rebuilt() {
        let session = |root: &DataFolder| listed_session(root, "notes");
        // Both index files torn.
        let (_tmp, root) = notes();
        lose_index(&root);
        assert_eq!(session(&root), Some("unclean_close"));
        rebuild_now(&root, PW).unwrap();
        assert_eq!(session(&root), None);

        // Both index files gone.
        let (_tmp, root) = notes();
        let index = store(&root).join(INDEX_DIR_NAME);
        crate::host_fs::remove_file(index.join(INDEX_FILE_NAME)).unwrap();
        crate::host_fs::remove_file(index.join(INDEX_COPY_FILE_NAME)).unwrap();
        assert_eq!(session(&root), Some("unclean_close"));
        rebuild_now(&root, PW).unwrap();
        assert_eq!(session(&root), None);
    }

    #[test]
    fn a_header_and_index_that_open_leave_nothing_to_rebuild() {
        let (_tmp, root) = notes();
        let before = pinned(&root);
        assert!(matches!(
            rebuild_now(&root, PW),
            Err(UprivError::VaultRebuildNotNeeded)
        ));
        assert_eq!(pinned(&root), before);
    }

    #[test]
    fn a_wrong_password_or_a_stop_changes_nothing() {
        let (_tmp, root) = notes();
        lose_index(&root);
        let primary = store(&root).join(INDEX_DIR_NAME).join(INDEX_FILE_NAME);
        let before = pinned(&root);
        assert!(matches!(
            rebuild_now(&root, b"wrong-password"),
            Err(UprivError::WrongPassword)
        ));
        let id = test_job_id();
        stop_job(&id).unwrap();
        assert!(matches!(
            rebuild_vault(&root, "notes", PW, &id),
            Err(UprivError::JobStopped)
        ));
        assert_eq!(pinned(&root), before);
        assert_eq!(crate::host_fs::read(&primary).unwrap(), b"torn primary");
    }

    #[test]
    fn the_newer_record_takes_a_path_and_the_older_blob_is_unclaimed() {
        let (_tmp, root) = notes();
        open_vault(&root, "notes", PW).unwrap();
        fs_write_file(&root, "notes", "/a.txt", b"older").unwrap();
        close_vault(&root, "notes").unwrap();
        let older = blob_of(&root, "a.txt");
        let older_bytes = crate::host_fs::read(&older).unwrap();
        open_vault(&root, "notes", PW).unwrap();
        fs_write_file(&root, "notes", "/a.txt", b"newer").unwrap();
        close_vault(&root, "notes").unwrap();
        // The older version's blob, as a seal that never flushed would leave
        // it; the close removed the folder it emptied.
        assert!(!older.host_exists());
        crate::host_fs::create_dir_all(older.parent().unwrap()).unwrap();
        crate::host_fs::write(&older, &older_bytes).unwrap();
        lose_index(&root);

        let rebuilt = rebuild_now(&root, PW).unwrap();
        assert_eq!(rebuilt.unclaimed, 1);
        open_vault(&root, "notes", PW).unwrap();
        assert_eq!(fs_read_file(&root, "notes", "/a.txt").unwrap(), b"newer");
        // The next open moved the older one to `unclaimed/`, named by its own record.
        let unclaimed = fs_unclaimed_list(&root, "notes").unwrap();
        assert_eq!(unclaimed.len(), 1);
        assert_eq!(unclaimed[0].file.as_ref().unwrap().path, "/a.txt");
        let names = std::slice::from_ref(&unclaimed[0].name);
        let (put_back, _) = fs_unclaimed_put_back(&root, "notes", names).unwrap();
        assert_eq!(
            fs_read_file(&root, "notes", &put_back[0]).unwrap(),
            b"older"
        );
        close_vault(&root, "notes").unwrap();
    }

    /// The count is what the next open lists: a copy a sync tool made beside
    /// a blob is one of them, and so is a blob nothing names.
    #[test]
    fn the_blobs_left_for_review_are_the_ones_the_next_open_lists() {
        let (_tmp, root) = notes_with_a_file();
        let blob = blob_of(&root, "a.txt");
        let bytes = crate::host_fs::read(&blob).unwrap();
        let id = blob.file_stem().unwrap().to_str().unwrap().to_string();
        crate::host_fs::write(blob.with_file_name(format!("{id} (1).blob")), &bytes).unwrap();
        let stray = "ab000000-0000-4000-8000-000000000001.blob";
        let shard = store(&root).join(DATA_DIR_NAME).join("ab");
        crate::host_fs::create_dir_all(&shard).unwrap();
        crate::host_fs::write(shard.join(stray), [7u8; 200]).unwrap();
        // The same blob in a folder that is not its own.
        let other = if id.starts_with("cd") { "ce" } else { "cd" };
        let shard = store(&root).join(DATA_DIR_NAME).join(other);
        crate::host_fs::create_dir_all(&shard).unwrap();
        crate::host_fs::write(shard.join(format!("{id}.blob")), &bytes).unwrap();
        lose_index(&root);

        let rebuilt = rebuild_now(&root, PW).unwrap();
        open_vault(&root, "notes", PW).unwrap();
        let listed = fs_unclaimed_list(&root, "notes").unwrap();
        assert!(listed.len() >= 2, "{listed:?}");
        assert_eq!(rebuilt.unclaimed, listed.len() as u64);
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_file_where_a_newer_file_stands_on_its_folder_is_unclaimed() {
        let (_tmp, root) = notes();
        open_vault(&root, "notes", PW).unwrap();
        fs_mkdir(&root, "notes", "/x").unwrap();
        fs_write_file(&root, "notes", "/x/y.txt", b"under a folder").unwrap();
        close_vault(&root, "notes").unwrap();
        let under = blob_of(&root, "x/y.txt");
        let under_bytes = crate::host_fs::read(&under).unwrap();
        open_vault(&root, "notes", PW).unwrap();
        fs_delete(&root, "notes", &["/x".into()], None).unwrap();
        fs_write_file(&root, "notes", "/x", b"a file now").unwrap();
        close_vault(&root, "notes").unwrap();
        crate::host_fs::create_dir_all(under.parent().unwrap()).unwrap();
        crate::host_fs::write(&under, &under_bytes).unwrap();
        lose_index(&root);

        assert_eq!(rebuild_now(&root, PW).unwrap().unclaimed, 1);
        reads(&root, PW, "/x", b"a file now");
    }

    #[test]
    fn a_blob_in_another_folder_comes_back_and_is_not_counted_for_review() {
        for beside_the_shards in [false, true] {
            let (_tmp, root) = notes();
            open_vault(&root, "notes", PW).unwrap();
            fs_write_file(&root, "notes", "/a.txt", b"moved by another program").unwrap();
            close_vault(&root, "notes").unwrap();
            let blob = blob_of(&root, "a.txt");
            let own = blob.parent().unwrap();
            let other = if beside_the_shards {
                own.parent().unwrap().to_path_buf()
            } else {
                own.with_file_name(if own.ends_with("00") { "01" } else { "00" })
            };
            crate::host_fs::create_dir_all(&other).unwrap();
            crate::host_fs::rename_unflushed(&blob, other.join(blob.file_name().unwrap())).unwrap();
            lose_index(&root);

            assert_eq!(rebuild_now(&root, PW).unwrap().unclaimed, 0);
            let opened = open_vault(&root, "notes", PW).unwrap();
            assert_eq!(opened.blobs_returned, 1);
            assert_eq!(
                fs_read_file(&root, "notes", "/a.txt").unwrap(),
                b"moved by another program"
            );
            close_vault(&root, "notes").unwrap();
        }
    }

    /// Cut the records off the blob of the one-chunk file `path`, as a blob
    /// no record was ever written for.
    fn strip_records(root: &DataFolder, path: &str) {
        let opened = open_store(store(root), PW).unwrap();
        let node = opened.index.find(path).unwrap();
        let (file_id, size, _) = node.as_file().unwrap();
        // Its one chunk: the 24-byte nonce, the bytes, and the 16-byte tag.
        let chunk_end = node.chunk_offsets().unwrap()[0] + 24 + size + 16;
        let blob = crate::store::blob_path(store(root), file_id).unwrap();
        let bytes = crate::host_fs::read(&blob).unwrap();
        assert!(bytes.len() as u64 > chunk_end, "the blob carries a record");
        crate::host_fs::write(&blob, &bytes[..chunk_end as usize]).unwrap();
    }

    #[test]
    fn a_blob_with_no_record_comes_back_from_the_newest_backup() {
        let (_tmp, root) = notes();
        open_vault(&root, "notes", PW).unwrap();
        fs_mkdir(&root, "notes", "/docs").unwrap();
        fs_write_file(&root, "notes", "/docs/a.txt", b"named by a backup").unwrap();
        close_vault(&root, "notes").unwrap();
        strip_records(&root, "docs/a.txt");
        lose_index(&root);

        assert_eq!(rebuild_now(&root, PW).unwrap().unclaimed, 0);
        reads(&root, PW, "/docs/a.txt", b"named by a backup");
    }

    #[test]
    fn a_file_renamed_since_its_record_takes_its_name_from_the_backup() {
        let (_tmp, root) = notes();
        open_vault(&root, "notes", PW).unwrap();
        fs_write_file(&root, "notes", "/before.txt", b"one body, two names").unwrap();
        close_vault(&root, "notes").unwrap();
        // A rename writes no record; the close's backup names it anew.
        open_vault(&root, "notes", PW).unwrap();
        crate::vault::fs_rename(&root, "notes", "/before.txt", "after.txt").unwrap();
        close_vault(&root, "notes").unwrap();
        lose_index(&root);

        rebuild_now(&root, PW).unwrap();
        open_vault(&root, "notes", PW).unwrap();
        assert_eq!(
            fs_read_file(&root, "notes", "/after.txt").unwrap(),
            b"one body, two names"
        );
        assert!(fs_read_file(&root, "notes", "/before.txt").is_err());
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_blob_with_no_record_or_a_cut_tail_still_comes_through() {
        let (_tmp, root) = notes();
        open_vault(&root, "notes", PW).unwrap();
        fs_write_file(&root, "notes", "/a.txt", b"its record is behind a cut").unwrap();
        close_vault(&root, "notes").unwrap();
        // An append a crash cut short.
        let blob = blob_of(&root, "a.txt");
        let mut bytes = crate::host_fs::read(&blob).unwrap();
        bytes.extend_from_slice(&[0x5a; 300]);
        crate::host_fs::write(&blob, &bytes).unwrap();
        // A blob nothing names: no record opens.
        let stray = store(&root)
            .join(DATA_DIR_NAME)
            .join("ab")
            .join("ab000000-0000-4000-8000-000000000001.blob");
        crate::host_fs::create_dir_all(stray.parent().unwrap()).unwrap();
        crate::host_fs::write(&stray, [7u8; 200]).unwrap();
        lose_index(&root);

        let rebuilt = rebuild_now(&root, PW).unwrap();
        assert_eq!(rebuilt.unclaimed, 1);
        open_vault(&root, "notes", PW).unwrap();
        assert_eq!(
            fs_read_file(&root, "notes", "/a.txt").unwrap(),
            b"its record is behind a cut"
        );
        let unclaimed = fs_unclaimed_list(&root, "notes").unwrap();
        assert_eq!(unclaimed.len(), 1);
        assert!(unclaimed[0].file.is_none());
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn records_survive_a_password_change() {
        let (_tmp, root) = notes_with_a_file();
        change_vault_password(&root, "notes", PW, NEXT, false, &test_job_id()).unwrap();
        lose_index(&root);

        rebuild_now(&root, NEXT).unwrap();
        reads(&root, NEXT, "/a.txt", b"kept");
    }

    #[test]
    fn the_save_count_goes_on_past_every_record() {
        let (_tmp, root) = notes_with_a_file();
        let blob = blob_of(&root, "a.txt");
        lose_index(&root);
        rebuild_now(&root, PW).unwrap();

        let opened = open_store(store(&root), PW).unwrap();
        let (file_id, _, _) = opened.index.find("a.txt").unwrap().as_file().unwrap();
        let record = crate::store::read_record(&blob, file_id, &opened.keys, false).unwrap();
        // Records written from now on are newer than any the rebuild read.
        assert!(opened.index.saves > record.save);
    }

    #[test]
    fn a_drive_with_no_room_for_the_copy_still_rebuilds_and_says_why() {
        let (_tmp, root) = notes_with_a_file();
        lose_index(&root);
        let saves_dir = root.backups_dir("notes").unwrap();
        let Some(available) = crate::host_fs::free_bytes(&saves_dir) else {
            return;
        };
        // A sparse file the copy would have to hold whole.
        let filler = store(&root).join("filler.bin");
        let file = std::fs::File::create(&filler).unwrap();
        if file.set_len(available.saturating_add(1 << 30)).is_err() {
            return;
        }
        drop(file);
        let before = pinned(&root);
        let rebuilt = rebuild_now(&root, PW).unwrap();
        assert_eq!(rebuilt.copy, None);
        assert_eq!(rebuilt.copy_skipped, Some(BackupSkip::NoRoom));
        assert!(rebuilt.tree_rebuilt);
        assert_eq!(pinned(&root), before);
        crate::host_fs::remove_file(&filler).unwrap();
        reads(&root, PW, "/a.txt", b"kept");
    }

    /// A vault `notes` whose backups go to its own row in `drive`.
    fn notes_backing_up_to(drive: &std::path::Path) -> (tempfile::TempDir, DataFolder) {
        let (tmp, root) = data_folder_with(&[]);
        let mut settings = sample_settings("notes", "Notes");
        backup_rows(&mut settings, &[drive]);
        create_vault(&root, settings, PW, FAST_KDF).unwrap();
        (tmp, root)
    }

    #[test]
    fn a_blob_with_no_record_comes_back_from_a_backup_in_a_row() {
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = notes_backing_up_to(drive.path());
        open_vault(&root, "notes", PW).unwrap();
        fs_mkdir(&root, "notes", "/docs").unwrap();
        fs_write_file(&root, "notes", "/docs/a.txt", b"named on the drive").unwrap();
        close_vault(&root, "notes").unwrap();
        strip_records(&root, "docs/a.txt");
        lose_index(&root);

        assert_eq!(rebuild_now(&root, PW).unwrap().unclaimed, 0);
        reads(&root, PW, "/docs/a.txt", b"named on the drive");
    }

    #[test]
    fn the_copy_before_a_rebuild_stays_in_the_data_folder_as_a_save() {
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = notes_backing_up_to(drive.path());
        lose_index(&root);

        rebuild_now(&root, PW).unwrap();

        let copies: Vec<_> = list_backups(&root, "notes")
            .unwrap()
            .into_iter()
            .filter(|backup| backup.pinned)
            .collect();
        assert_eq!(copies.len(), 1);
        assert!(copies[0].key.starts_with("data/"));
        assert!(copies[0].path.host_is_file());
    }

    #[test]
    fn a_lost_header_comes_back_from_the_key_copies() {
        let (_tmp, root) = notes_with_a_file();
        let generation = open_store(store(&root), PW).unwrap().header.top.generation;
        lose_header(&root);
        assert!(matches!(
            open_vault(&root, "notes", PW),
            Err(UprivError::VaultHeaderUnreadable)
        ));
        let rebuilt = rebuild_now(&root, PW).unwrap();
        assert!(rebuilt.header_restored);
        assert!(!rebuilt.tree_rebuilt, "the index opens under it");
        assert!(!rebuilt.storage_reset);
        let opened = open_store(store(&root), PW).unwrap();
        assert!(opened.header.top.generation > generation);
        assert!(opened.index.key_copies_due);
        drop(opened);
        reads(&root, PW, "/a.txt", b"kept");
    }

    #[test]
    fn a_lost_header_and_index_come_back_header_first() {
        let (_tmp, root) = notes_with_a_file();
        lose_header(&root);
        lose_index(&root);
        let rebuilt = rebuild_now(&root, PW).unwrap();
        assert!(rebuilt.header_restored);
        assert!(rebuilt.tree_rebuilt);
        // The copy from before holds the header read back, so it opens.
        assert!(rebuilt.copy.is_some());
        reads(&root, PW, "/a.txt", b"kept");
    }

    #[test]
    fn no_key_copy_the_password_opens_is_a_wrong_password() {
        let (_tmp, root) = notes_with_a_file();
        lose_header(&root);
        assert!(matches!(
            rebuild_now(&root, b"wrong-password"),
            Err(UprivError::WrongPassword)
        ));
        assert!(!VaultHeader::path(store(&root)).host_exists());
    }

    #[test]
    fn the_header_comes_back_with_the_unlock_effort_chosen_last() {
        let (_tmp, root) = notes_with_a_file();
        let blob = blob_of(&root, "a.txt");
        let earlier = crate::host_fs::read(&blob).unwrap()[..KEY_COPY_LEN as usize].to_vec();
        change_vault_kdf(&root, "notes", PW, OTHER_KDF, &test_job_id()).unwrap();
        // A pass that did not reach this blob: its key copy is the earlier cost.
        let mut bytes = crate::host_fs::read(&blob).unwrap();
        bytes[..KEY_COPY_LEN as usize].copy_from_slice(&earlier);
        crate::host_fs::write(&blob, &bytes).unwrap();
        lose_header(&root);

        rebuild_now(&root, PW).unwrap();
        assert_eq!(crate::store::probe_kdf_cost(store(&root)), Some(OTHER_KDF));
        let header = crate::store::load_header(store(&root)).unwrap();
        assert_eq!(header.top.kdf.parallelism, ARGON2_LANES);
        reads(&root, PW, "/a.txt", b"kept");
    }

    /// Write `bytes` over the blob of `path` from `at` on.
    fn overwrite_blob(blob: &Path, at: usize, bytes: &[u8]) {
        let mut raw = crate::host_fs::read(blob).unwrap();
        raw[at..at + bytes.len()].copy_from_slice(bytes);
        crate::host_fs::write(blob, &raw).unwrap();
    }

    /// The same damage in both header files, as when a bit flips in RAM
    /// before they are written: the password still opens the files, so the
    /// header comes back from them.
    #[test]
    fn a_header_damaged_in_both_files_comes_back_with_the_password() {
        type Damage = fn(&mut VaultHeader);
        let damages: [(&str, Damage); 4] = [
            ("keys", |header| {
                let keys = &mut header.top.wrapped_keys_b64;
                let first = if keys.starts_with('A') { "B" } else { "A" };
                keys.replace_range(..1, first);
            }),
            ("salt", |header| {
                let salt = &mut header.top.kdf.salt_b64;
                let first = if salt.starts_with('A') { "B" } else { "A" };
                salt.replace_range(..1, first);
            }),
            ("identity", |header| {
                let damaged = header.content_identity.as_u128() ^ 1;
                header.content_identity = uuid::Uuid::from_u128(damaged);
            }),
            ("generation", |header| header.top.generation ^= 1 << 9),
        ];
        let (_tmp, root) = notes_with_a_file();
        for (what, damage) in damages {
            let mut header = crate::store::load_header(store(&root)).unwrap();
            damage(&mut header);
            save_header(store(&root), &header).unwrap();
            let written = crate::test_support::dir_bytes(&store(&root));
            assert!(
                matches!(
                    open_vault(&root, "notes", b"wrong-password"),
                    Err(UprivError::WrongPassword)
                ),
                "{what}"
            );
            assert!(
                matches!(
                    open_vault(&root, "notes", PW),
                    Err(UprivError::VaultHeaderUnreadable)
                ),
                "{what}"
            );
            assert_eq!(crate::test_support::dir_bytes(&store(&root)), written);
            let rebuilt = rebuild_now(&root, PW).unwrap();
            assert!(rebuilt.header_restored && !rebuilt.tree_rebuilt, "{what}");
            reads(&root, PW, "/a.txt", b"kept");
        }
    }

    /// A blob of another vault in `data/` never gives this one its header.
    #[test]
    fn another_vault_s_password_brings_back_no_header() {
        let (_tmp, root) = notes_with_a_file();
        create_vault(&root, sample_settings("other", "Other"), NEXT, FAST_KDF).unwrap();
        open_vault(&root, "other", NEXT).unwrap();
        fs_write_file(&root, "other", "/b.txt", b"another").unwrap();
        close_vault(&root, "other").unwrap();
        let other = root.vault_dir("other").unwrap().join("store/data");
        crate::test_support::copy_dir(&other, &store(&root).join("data"));
        assert!(matches!(
            open_vault(&root, "notes", NEXT),
            Err(UprivError::WrongPassword)
        ));
        assert!(matches!(
            rebuild_now(&root, NEXT),
            Err(UprivError::WrongPassword)
        ));
        reads(&root, PW, "/a.txt", b"kept");
    }

    /// The header says the store's number: a key copy with another, or with
    /// a generation its own keys refuse, is damaged. It neither reads as a
    /// newer vault nor stands in the way of the rebuild.
    #[test]
    fn a_damaged_key_copy_never_holds_a_rebuild_up() {
        for (at, bytes) in [(4, 3u32.to_le_bytes()), (68, (1u32 << 20).to_le_bytes())] {
            let (_tmp, root) = notes_with_a_file();
            overwrite_blob(&blob_of(&root, "a.txt"), at, &bytes);
            assert!(matches!(
                open_vault(&root, "notes", b"wrong-password"),
                Err(UprivError::WrongPassword)
            ));
            lose_index(&root);
            assert!(matches!(
                open_vault(&root, "notes", PW),
                Err(UprivError::VaultIndexUnreadable { .. })
            ));
            assert!(rebuild_now(&root, PW).unwrap().tree_rebuilt);
            reads(&root, PW, "/a.txt", b"kept");
        }
    }

    /// With both header files lost, most of the key copies say whose store it
    /// is.
    #[test]
    fn a_lost_header_goes_by_the_number_of_most_key_copies() {
        let (_tmp, root) = notes();
        open_vault(&root, "notes", PW).unwrap();
        for name in ["/a.txt", "/b.txt", "/c.txt"] {
            fs_write_file(&root, "notes", name, b"kept").unwrap();
        }
        close_vault(&root, "notes").unwrap();
        let blobs = crate::store::list_blobs(&store(&root)).unwrap();
        lose_header(&root);
        for (blob, _) in &blobs[blobs.len() / 2 - 1..] {
            overwrite_blob(blob, 4, &2u32.to_le_bytes());
        }
        let written = crate::test_support::dir_bytes(&store(&root));
        assert!(matches!(
            rebuild_now(&root, PW),
            Err(UprivError::FileTooNew {
                file: crate::settings::tolerant::FileKind::Blob,
                format_version: 2
            })
        ));
        assert_eq!(crate::test_support::dir_bytes(&store(&root)), written);
        for (blob, _) in &blobs[blobs.len() / 2..] {
            overwrite_blob(blob, 4, &1u32.to_le_bytes());
        }
        assert!(rebuild_now(&root, PW).unwrap().header_restored);
        for name in ["/a.txt", "/b.txt", "/c.txt"] {
            reads(&root, PW, name, b"kept");
        }
    }

    /// The pass after a change was cut off, so the files still hold the
    /// earlier keyring: its password is an earlier one, told by one derive
    /// more than the header's own.
    #[test]
    fn the_password_of_key_copies_behind_the_header_is_an_earlier_one() {
        let (_tmp, root) = notes_with_a_file();
        let blob = blob_of(&root, "a.txt");
        let earlier = crate::host_fs::read(&blob).unwrap()[..KEY_COPY_LEN as usize].to_vec();
        change_vault_password(&root, "notes", PW, NEXT, false, &test_job_id()).unwrap();
        open_vault(&root, "notes", NEXT).unwrap();
        close_vault(&root, "notes").unwrap();
        for (blob, _) in crate::store::list_blobs(&store(&root)).unwrap() {
            // All but the file id.
            overwrite_blob(&blob, 40, &earlier[40..]);
        }
        let derives = crate::store::derive_count();
        assert!(matches!(
            open_vault(&root, "notes", PW),
            Err(UprivError::PasswordOutdated)
        ));
        assert_eq!(crate::store::derive_count() - derives, 2);
        assert!(matches!(
            open_vault(&root, "notes", b"wrong-password"),
            Err(UprivError::WrongPassword)
        ));
        reads(&root, NEXT, "/a.txt", b"kept");
    }

    #[test]
    fn a_header_from_before_an_unlock_effort_change_is_read_back_from_the_files() {
        let (_tmp, root) = notes_with_a_file();
        let [earlier, _] = header_files(&root);
        change_vault_kdf(&root, "notes", PW, OTHER_KDF, &test_job_id()).unwrap();
        crate::host_fs::write(VaultHeader::path(store(&root)), &earlier).unwrap();
        crate::host_fs::remove_file(VaultHeader::copy_path(store(&root))).unwrap();

        assert!(matches!(
            open_vault(&root, "notes", PW),
            Err(UprivError::VaultHeaderUnreadable)
        ));
        let rebuilt = rebuild_now(&root, PW).unwrap();
        assert!(rebuilt.header_restored);
        assert_eq!(crate::store::probe_kdf_cost(store(&root)), Some(OTHER_KDF));
        reads(&root, PW, "/a.txt", b"kept");
    }

    #[test]
    fn a_header_from_before_a_password_change_is_an_earlier_password() {
        let (_tmp, root) = notes_with_a_file();
        let [earlier, earlier_copy] = header_files(&root);
        change_vault_password(&root, "notes", PW, NEXT, false, &test_job_id()).unwrap();

        // One file put back: the old password is an earlier one, and the
        // current one repairs it.
        crate::host_fs::write(VaultHeader::path(store(&root)), &earlier).unwrap();
        let written = crate::test_support::dir_bytes(&store(&root));
        assert!(matches!(
            open_vault(&root, "notes", PW),
            Err(UprivError::PasswordOutdated)
        ));
        assert_eq!(crate::test_support::dir_bytes(&store(&root)), written);
        reads(&root, NEXT, "/a.txt", b"kept");
        assert_ne!(
            crate::host_fs::read(VaultHeader::path(store(&root))).unwrap(),
            earlier
        );

        // Both put back: the current password reads the header back from the
        // files; the old one is refused and seals nothing.
        crate::host_fs::write(VaultHeader::path(store(&root)), &earlier).unwrap();
        crate::host_fs::write(VaultHeader::copy_path(store(&root)), &earlier_copy).unwrap();
        lose_index(&root);
        let written = crate::test_support::dir_bytes(&store(&root));
        assert!(matches!(
            rebuild_now(&root, PW),
            Err(UprivError::PasswordOutdated)
        ));
        assert_eq!(crate::test_support::dir_bytes(&store(&root)), written);
        assert!(matches!(
            open_vault(&root, "notes", NEXT),
            Err(UprivError::VaultHeaderUnreadable)
        ));
        let rebuilt = rebuild_now(&root, NEXT).unwrap();
        assert!(rebuilt.header_restored);
        reads(&root, NEXT, "/a.txt", b"kept");
    }
}
