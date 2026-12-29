//! A closed vault's store, unlocked by a job that changes it with no session:
//! the password change and its Finish, the Unlock effort change, and the
//! rebuild. The job holds the vault's directory lock and its lock file, so no
//! session opens meanwhile, in this app or another.
//!
//! It seals as a session does: the blobs a seal drops are listed as released
//! in the index it writes, and taken out once that seal is flushed, by the
//! vault's Overwriting mode ([`take_out_released`]). Its index and the
//! records it writes are padded as the vault's Hide file sizes says when the
//! store is unlocked ([`hide_sizes_setting`]). Every write of the header or index
//! records the store's hash in the same step, so the list never reads one as
//! a change outside Upriv.
//!
//! A job runs its change through [`ClosedStore::changing`]: the open's checks
//! apply ([`ClosedStore::check_rewritten`]) and the positions list goes
//! before the change writes anything, and once the change returns, whatever
//! it answers, the list of the tree the store's index file holds is written
//! (`changing` names the one case that writes none). The job erases the
//! waiting folder itself, between its steps ([`ClosedStore::erase_waiting`]);
//! the store's own seals only take out, since an open runs them too.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use crate::config::load_vault_config;
use crate::error::{Result, UprivError};
use crate::host_fs::HostFsQuery;
use crate::logging::{log_event, LogLevel};
use crate::paths::DataFolder;
use crate::runtime_state::{hold_vault, mark_session_closed};
use crate::session::{
    check_unlock_allowed, counts_as_failed_unlock, ensure_vault_session_closed,
    is_vault_closing_at, is_vault_open_at, record_unlock_failure, record_unlock_success,
    with_vault_dir_lock, Job, PreparingGuard,
};
use crate::store::{
    erasing_items, flush_index_parts, index_file_hash, index_logical_hash, remove_empty_erasing,
    remove_vacated, settle_unclaimed, unlock, Kek, Keyring, ReleasedBlob, Sealed, StoreAnchor,
    Unlock, VaultHeader, VaultIndex,
};

use super::erase::DeleteMode;
use super::header_commit::{commit_header, CommitRecord};
use super::persistence::load_vault_persistence;
use super::release::{overwrite_mode, take_out_released};
use super::wipe::PreviousCopies;

/// A closed vault's store whose header and index opened together.
pub(crate) struct ClosedStore {
    pub vault_dir: PathBuf,
    pub vault_id: String,
    pub header: VaultHeader,
    pub keys: Keyring,
    /// The KEK of `keys`' block: a header write under the same password and
    /// settings needs no derive. Wiped when it drops.
    pub kek: Kek,
    pub index: VaultIndex,
    /// `data/` and `unclaimed/` were matched with the tree ([`Self::settle`]), and
    /// no file was found missing for the first time: only then are released
    /// blobs taken out.
    pub settled: bool,
    /// How many blobs [`Self::settle`] put back from another shard folder of `data/`.
    pub blobs_returned: usize,
    /// The store as the unlock found it: nothing is written once another
    /// folder is at its path.
    pub anchor: Arc<StoreAnchor>,
    /// The hash of the store's primary index file (`store::index_file_hash`):
    /// as the unlock opened it, then as each seal and commit of the store
    /// wrote it. A write that fails leaves that file as it was, and the hash
    /// with it. `None` while the store has not written an index it was handed
    /// with no hash.
    index_hash: Option<String>,
    /// A positions list built from the store's tree fits the index file on
    /// disk: the unlock found the list of the tree it opened
    /// ([`Self::check_rewritten`]), or a seal or a commit of the store wrote
    /// that file since, carrying the open's checks.
    list_fits: bool,
    /// The vault's setting overwrites what it lets go of, as the open's
    /// checks read it ([`Self::check_rewritten`]): the positions list a job
    /// writes then marks the rewritten blobs `old`.
    overwrites: bool,
    /// The positions list could not be taken out ([`Self::take_list_out`]):
    /// the next [`Self::settle`] seals whatever it finds.
    seal_due: bool,
}

impl ClosedStore {
    /// The store of the vault at `vault_dir` an unlock opened, not settled
    /// yet, whose seals hide file sizes as its `config.toml` says now.
    /// `index_hash` is the hash of the index file `index` came from, when the
    /// unlock gave one.
    pub(crate) fn new(
        vault_dir: &Path,
        vault_id: &str,
        header: VaultHeader,
        keys: Keyring,
        kek: Kek,
        mut index: VaultIndex,
        index_hash: Option<String>,
    ) -> Self {
        index.hide_sizes = hide_sizes_setting(vault_dir);
        let store = vault_dir.join(crate::paths::STORE_DIR_NAME);
        Self {
            vault_dir: vault_dir.to_path_buf(),
            vault_id: vault_id.to_string(),
            header,
            keys,
            kek,
            index,
            settled: false,
            blobs_returned: 0,
            anchor: Arc::new(StoreAnchor::open(&store)),
            index_hash,
            list_fits: false,
            overwrites: false,
            seal_due: false,
        }
    }

    pub(crate) fn store_dir(&self) -> PathBuf {
        self.anchor.store().to_path_buf()
    }

    /// The open's checks, right after the unlock and before anything is
    /// written, in a mode that overwrites when `overwrites` says so (an open
    /// applies them, and every job on the closed vault through
    /// [`Self::changing`]):
    ///
    /// - The last normal close overwrote every dead span of this very tree
    ///   ([`spans_overwritten`]): its rewritten list goes, and the next seal
    ///   carries that.
    /// - In a mode that overwrites, a tree with no positions list of its own
    ///   follows a session or a job that ended in a crash, or a list that
    ///   could not be written: any blob may hold pieces no sealed index
    ///   names, so every file joins the rewritten list. A tree the store
    ///   sealed itself, a pending password change settled, has no list.
    pub(crate) fn check_rewritten(&mut self, overwrites: bool) {
        self.overwrites = overwrites;
        if spans_overwritten(&self.vault_dir, &self.index) {
            self.index.clear_rewritten();
        }
        let listed = super::positions::listed(&self.store_dir(), self.index_hash.as_deref());
        self.list_fits = listed;
        if !listed && overwrites {
            self.index.note_all_rewritten();
        }
    }

    /// Run `work`, a job's change of this store, once the open's checks are
    /// applied by the vault's setting as `config.toml` says now
    /// ([`Self::check_rewritten`]). The positions list goes first, so it
    /// never describes the job. Once `work` returns, whatever it answers, the
    /// list of the tree in the store's index file is written
    /// ([`super::positions::write_after_job`]), and the folders the take-outs
    /// emptied go, with the waiting folder once empty. A job that wrote no
    /// index after an unlock that found no list leaves none, so the next
    /// unlock still notes every file rewritten: the sealed tree does not
    /// carry that note.
    pub(crate) fn changing<T>(&mut self, work: impl FnOnce(&mut Self) -> Result<T>) -> Result<T> {
        self.check_rewritten(overwrite_mode(&self.vault_dir).overwrites());
        let store = self.store_dir();
        self.take_list_out();
        let answer = work(self);
        // Another store may be at the path: its files stay as they are.
        self.anchor.ensure(true)?;
        if let Some(hash) = self.index_hash.clone().filter(|_| self.list_fits) {
            super::positions::write_after_job(
                &store,
                &self.vault_id,
                &self.index,
                hash,
                self.overwrites,
            );
        }
        remove_empty_erasing(&store);
        remove_vacated(std::mem::take(&mut self.index.vacated));
        answer
    }

    /// Overwrite every item of the waiting folder in full, between the steps
    /// of a job on the closed vault: with
    /// `job`'s stop, or to its end with no job, once the change is made.
    /// Never fails: what it could not overwrite, or a stop left, stays for
    /// the next close or job. Then the waiting folder goes once empty, and
    /// so do the folders of `data/` the take-outs emptied.
    pub(crate) fn erase_waiting(&mut self, job: Option<&Job>) {
        let store = self.store_dir();
        let listed = erasing_items(&store);
        // Nothing in this step makes the folder, so one the listing did not
        // find is not looked for again.
        let waiting_folder = !matches!(listed, Ok(None));
        let items = listed.ok().flatten().unwrap_or_default();
        if !items.is_empty() {
            // The job's own bar and step stay as they are.
            let job = job.map_or_else(Job::untracked, |job| Job::stopped_by(job.stop_flag()));
            let erased = super::erase::erase_waiting(&self.anchor, items, &job);
            let items = erased.items.to_string();
            log_event(
                LogLevel::Info,
                "vault_waiting_erased",
                &[("id", self.vault_id.as_str()), ("items", items.as_str())],
            );
            if erased.left > 0 {
                let left = erased.left.to_string();
                log_event(
                    LogLevel::Warn,
                    "vault_erase_left",
                    &[("id", self.vault_id.as_str()), ("count", left.as_str())],
                );
            }
        }
        if waiting_folder {
            remove_empty_erasing(&store);
        }
        remove_vacated(std::mem::take(&mut self.index.vacated));
    }

    /// Match `data/` and `unclaimed/` with the tree, as an open does
    /// ([`settle_unclaimed`]), and seal what that changed. When the walk found
    /// a file missing for the first time, it moved the released blobs to
    /// `unclaimed/` and emptied the list, so what a later seal releases is
    /// safe to take out.
    pub(crate) fn settle(&mut self) -> Result<()> {
        let store = self.store_dir();
        let vault_dir = self.vault_dir.clone();
        let backup_zips = || super::backup::backup_zips_newest_first(&vault_dir);
        self.settled = true;
        let settled = settle_unclaimed(&store, &self.keys, &mut self.index, &backup_zips);
        self.blobs_returned += settled.returned;
        if settled.seal || std::mem::take(&mut self.seal_due) {
            self.seal(Vec::new())?;
        }
        Ok(())
    }

    /// Take the positions list out of the store before anything is written,
    /// after the open's checks ([`Self::check_rewritten`]). A list that
    /// cannot be removed still matches the index file until a seal replaces
    /// it, so a crash before then would leave a list that hides what came
    /// after it. The store then counts as one whose list did not match:
    /// every file is noted rewritten in a mode that overwrites, the next
    /// [`Self::settle`] seals at once so the list stops matching, and the log
    /// says `positions_kept`.
    pub(crate) fn take_list_out(&mut self) {
        if super::positions::remove(&self.store_dir()) {
            return;
        }
        self.list_fits = false;
        if self.overwrites {
            self.index.note_all_rewritten();
        }
        self.seal_due = true;
        log_event(
            LogLevel::Warn,
            "positions_kept",
            &[("id", self.vault_id.as_str())],
        );
    }

    /// [`Self::seal_under`] the store's own keys.
    pub(crate) fn seal(&mut self, dropped: Vec<ReleasedBlob>) -> Result<Sealed> {
        let keys = self.keys.clone();
        self.seal_under(&keys, dropped)
    }

    /// Seal the tree under `keys`' pair, with `dropped` listed as released,
    /// and record the store's hash. A seal that flushed takes out what the
    /// released list holds, once the store is settled. An error takes
    /// `dropped` off the list again and leaves the previous index on disk.
    /// The vault's Overwriting mode is read for each seal.
    pub(crate) fn seal_under(
        &mut self,
        keys: &Keyring,
        dropped: Vec<ReleasedBlob>,
    ) -> Result<Sealed> {
        let mode = overwrite_mode(&self.vault_dir);
        let listed = self.index.list_released(dropped);
        let previous = PreviousCopies::of(mode);
        let sealed = match flush_index_parts(&self.anchor, keys, &mut self.index, previous) {
            Ok((bytes, sealed)) => {
                self.index_hash = Some(index_file_hash(&bytes));
                self.list_fits = true;
                sealed
            }
            Err(error) => {
                self.index.unlist_released(&listed);
                return Err(error);
            }
        };
        if sealed == Sealed::Flushed {
            self.index.clear_unsealed_holes();
            self.take_out(Some(keys), mode);
        }
        self.record(CommitRecord::Hash);
        Ok(sealed)
    }

    /// After a seal that flushed, under `keys` or the store's own: take out
    /// what the released list holds by `mode`, once the store is settled
    /// ([`take_out_released`]). It runs to its end: the job takes a stop
    /// between its own steps.
    fn take_out(&mut self, keys: Option<&Keyring>, mode: DeleteMode) {
        if !self.settled || !self.index.has_released_to_take_out() {
            return;
        }
        take_out_released(
            &self.anchor,
            &mut self.index,
            keys.unwrap_or(&self.keys),
            mode,
            &Job::untracked(),
        );
    }

    /// Make `keys` the header's top block with the tree, through the
    /// four-write commit ([`commit_header`]), and record the store as
    /// `record` says. The index is sealed with `key_copies_due` on. The
    /// store then holds `keys` and `kek`.
    pub(crate) fn commit(&mut self, keys: Keyring, kek: Kek, record: CommitRecord) -> Result<()> {
        let mode = overwrite_mode(&self.vault_dir);
        let committed = commit_header(
            &self.anchor,
            &self.vault_id,
            &self.header,
            &keys,
            &mut self.index,
            record,
            PreviousCopies::of(mode),
        )?;
        if self.keys.write_logical_hash() != keys.write_logical_hash() {
            let old_hash = index_logical_hash(&self.index, &self.keys);
            let new_hash = index_logical_hash(&self.index, &keys);
            let _ = super::persistence::rekey_backup_index_hashes(
                &self.vault_dir,
                &self.vault_id,
                &old_hash,
                &new_hash,
            );
        }
        self.header = committed.header;
        self.keys = keys;
        self.kek = kek;
        self.index_hash = Some(committed.index_hash);
        self.list_fits = true;
        if committed.sealed == Sealed::Flushed {
            self.take_out(None, mode);
        }
        Ok(())
    }

    /// Record the store as a write left it ([`CommitRecord`]). Its tree is
    /// named under the store's own keys, as every record of a tree is until
    /// new ones commit ([`Self::commit`]).
    pub(crate) fn record(&self, record: CommitRecord) {
        let tree = index_logical_hash(&self.index, &self.keys);
        super::header_commit::record_commit(&self.vault_dir, &self.vault_id, record, Some(tree));
    }
}

/// Unlock the closed vault at `vault_dir` with `password` ([`unlock`]) and let
/// `decide` turn what it opened, or why it opened nothing, into the caller's
/// answer, under the unlock limit: an answer [`counts_as_failed_unlock`]
/// counts once, and any other clears the count. A twin file the unlock writes
/// again replaces the old one by the vault's setting. The caller holds the
/// process unlock gate.
pub(crate) fn unlock_counted<T>(
    vault_dir: &Path,
    password: &[u8],
    decide: impl FnOnce(Result<Unlock>) -> Result<T>,
) -> Result<T> {
    if password.is_empty() {
        return Err(UprivError::WrongPassword);
    }
    check_unlock_allowed(vault_dir)?;
    let store = vault_dir.join(crate::paths::STORE_DIR_NAME);
    let previous = PreviousCopies::of(overwrite_mode(vault_dir));
    let answer = decide(unlock(&store, password, previous));
    match &answer {
        Ok(_) => record_unlock_success(vault_dir),
        Err(error) if counts_as_failed_unlock(error) => {
            let _ = record_unlock_failure(vault_dir);
        }
        Err(_) => {}
    }
    answer
}

/// A steady unlock of the vault `vault_id`, as a [`ClosedStore`]; a pending
/// password change is refused ([`UprivError::PasswordChangeInterrupted`]),
/// and a lost index is its error. The store's twin files a repair wrote are
/// recorded.
pub(crate) fn steady(
    vault_dir: &Path,
    vault_id: &str,
    unlocked: Result<Unlock>,
) -> Result<ClosedStore> {
    match unlocked? {
        Unlock::Steady(unlocked) => {
            let store = ClosedStore::new(
                vault_dir,
                vault_id,
                unlocked.header,
                unlocked.keys,
                unlocked.kek,
                unlocked.index,
                Some(unlocked.index_hash),
            );
            if unlocked.repaired {
                store.record(CommitRecord::Hash);
            }
            Ok(store)
        }
        Unlock::Pending(_) => Err(UprivError::PasswordChangeInterrupted),
        Unlock::IndexLost(lost) => Err(lost.why),
    }
}

/// Run `work` on the closed vault `vault_id` under its locks, after the
/// checks every change makes ([`lock_closed_vault`]), and with no password
/// change pending: only an open and a rebuild settle one.
pub(crate) fn with_closed_vault<T>(
    root: &DataFolder,
    vault_id: &str,
    work: impl FnOnce(&Path) -> Result<T>,
) -> Result<T> {
    lock_closed_vault(root, vault_id, |vault_dir| {
        if change_pending(vault_dir) {
            return Err(UprivError::PasswordChangeInterrupted);
        }
        work(vault_dir)
    })
}

/// Run `work`, which unlocks the closed vault `vault_id` and seals it, under
/// its locks: no file of it a newer Upriv wrote, the vault closed and held here
/// against another app, no plain-text folder left, no delete started. Once it
/// succeeds, a session on record that nothing closed is settled, as an unlock
/// and its close settle it. The unlock says what a failed write of that leaves.
pub(crate) fn lock_closed_vault<T>(
    root: &DataFolder,
    vault_id: &str,
    work: impl FnOnce(&Path) -> Result<T>,
) -> Result<T> {
    let vault_dir = root.vault_dir(vault_id)?;
    if !vault_dir.host_is_dir() {
        return Err(UprivError::VaultNotFound(vault_dir));
    }
    ensure_vault_session_closed(&vault_dir)?;
    let _preparing = PreparingGuard::enter_exclusive(&vault_dir)?;
    with_vault_dir_lock(&vault_dir, || {
        if is_vault_open_at(&vault_dir) || is_vault_closing_at(&vault_dir) {
            return Err(UprivError::VaultMustBeClosed);
        }
        // Before anything of the vault is read, to the end of the work.
        let _held = hold_vault(root, vault_id)?;
        super::refuse_newer_vault_files(root, &vault_dir)?;
        super::plain::ensure_no_leftover(root, vault_id)?;
        super::delete::refuse_deleting(&vault_dir)?;
        let done = work(&vault_dir)?;
        let _ = mark_session_closed(root, vault_id);
        Ok(done)
    })
}

/// Whether the vault at `vault_dir` hides its file sizes, as its
/// `config.toml` says now: on when that does not read, as when the setting
/// is absent. A session reads it at its open, a job on the closed vault at
/// its unlock, and it holds until the end of either.
pub(crate) fn hide_sizes_setting(vault_dir: &Path) -> bool {
    load_vault_config(vault_dir).map_or(true, |config| config.security.hide_sizes)
}

/// The last normal close overwrote every dead span of the very tree `index`
/// holds ([`spans_overwritten_save`]): its rewritten list has nothing left to
/// overwrite.
fn spans_overwritten(vault_dir: &Path, index: &VaultIndex) -> bool {
    spans_overwritten_save(vault_dir) == Some(index.saves)
}

/// The save count of the tree whose every dead span the last normal close of
/// the vault at `vault_dir` overwrote
/// ([`super::persistence::VaultPersistence::spans_overwritten_save`]).
pub(crate) fn spans_overwritten_save(vault_dir: &Path) -> Option<u64> {
    load_vault_persistence(vault_dir)
        .ok()
        .flatten()
        .and_then(|persistence| persistence.spans_overwritten_save)
}

/// True when either header file of the store at `vault_dir` holds a pending
/// password change. Reads the header files only, so it needs no password.
pub(crate) fn change_pending(vault_dir: &Path) -> bool {
    let store = vault_dir.join(crate::paths::STORE_DIR_NAME);
    crate::store::read_header_files(&store)
        .iter()
        .filter_map(crate::store::HeaderRead::present)
        .filter_map(|file| file.header.as_ref().ok())
        .any(|header| header.change.is_some())
}

/// A flow on a closed vault ended a step with something left for later: log
/// it with the vault folder id and a fixed reason, never an error's text.
pub(crate) fn log_left(vault_id: &str, event: &str, reason: &'static str) {
    log_event(
        LogLevel::Warn,
        event,
        &[("id", vault_id), ("reason", reason)],
    );
}
