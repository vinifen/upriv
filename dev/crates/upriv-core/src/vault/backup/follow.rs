//! A renamed vault's backups go to the folder of its new name.
//!
//! The one beside `.upriv` goes with the rename itself ([`MovedBackups`]). Any
//! other may be on a drive that is away, so it waits: it keeps the name of the
//! earlier id, which its record alone says
//! ([`BackupFolderRef::waits_for`]), and stays the vault's folder there until
//! it takes the new one. Each backup moves what waits before it looks at any
//! folder ([`follow_before_backup`]), and a job does it right after the rename
//! ([`follow_vault_rename`]). A folder that cannot be renamed now goes on
//! waiting, and nothing is said to have failed: its backups are where the
//! record says.
//!
//! Every step is a rename on one drive. No byte is copied or erased, and no
//! file is replaced.

use super::super::persistence::{load_or_new_record, load_vault_persistence_readonly};
use super::movement::rename_to_free;
use super::*;
use crate::error::FolderWait;
use crate::folder_probe::{can_hold_name, within_limit_unless, CheckKind};
use crate::host_fs::entry_kind;
use crate::runtime_state::hold_vault;
use crate::session::{is_vault_closing_at, BackupsFollowGuard};
use crate::settings::file_notices::{note_backups_stayed, NoticeVault};
use std::io::ErrorKind;
use std::time::Duration;

/// Between two looks at what holds the vault's backups.
const HOLD_PAUSE: Duration = Duration::from_millis(50);

/// A folder of a vault's backups that waits for the vault's new name.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::vault) struct WaitingFolder {
    pub(in crate::vault) folder: BackupFolderRef,
    pub(in crate::vault) why: FolderWait,
}

/// What [`follow_vault_rename`] came to.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FollowedRename {
    /// The folders of this device that still wait.
    pub waiting: Vec<String>,
}

/// `backup_follow_rename`: the job after the rename of a vault from
/// `previous_id` to `vault_id`. `take_others` takes the backups of this vault
/// that are not on record here too; nothing keeps that choice for a folder
/// that goes on waiting. A stop puts back what had moved of the folder it was
/// in, and the answer names the folders that wait.
pub fn follow_vault_rename(
    root: &DataFolder,
    vault_id: &str,
    previous_id: &str,
    take_others: bool,
    job_id: &str,
) -> Result<FollowedRename> {
    let vault_dir = root.vault_dir(vault_id)?;
    Job::run(job_id, JobKind::BackupFollowRename, Some(vault_id), |job| {
        let stopped = || job.is_stopped();
        // A backup writes with the directory lock, or while the vault closes,
        // and moves what waits before it looks at any folder. One that is past
        // that writes where it looked: nothing is renamed under it.
        let nothing_writes = || {
            ensure_data_folder_idle(root.root())?;
            if is_vault_closing_at(&vault_dir) {
                return Ok(false);
            }
            match try_with_vault_dir_lock(&vault_dir, || hold_vault(root, vault_id)) {
                Ok(_) => Ok(true),
                Err(UprivError::VaultBusy) => Ok(false),
                Err(error) => Err(error),
            }
        };
        let waiting = match hold_backups(&vault_dir, &stopped, nothing_writes) {
            Ok(_held) => {
                // Looked for first: a folder that waits leaves the record by
                // its old name.
                let folder =
                    folder_not_on_record(root, &vault_dir, vault_id, previous_id, &stopped);
                let waiting = follow_waiting(&vault_dir, vault_id, take_others, &stopped);
                if let Some(folder) = &folder {
                    let follow = Follow {
                        vault_dir: &vault_dir,
                        vault_id,
                        folder,
                        stopped: &stopped,
                    };
                    follow.leave_or_take(take_others);
                }
                waiting
            }
            Err(_) => still_waiting(&vault_dir, vault_id),
        };
        if job.is_stopped() {
            job.end_as_stopped();
        }
        Ok(FollowedRename {
            waiting: shown(&waiting),
        })
    })
}

/// The first part of a backup, whose caller keeps every other write of the
/// vault's backups out: what waits takes the vault's name, so the backup finds
/// one folder in each place. A move already running is waited for, until
/// `stopped`. With a copy reading one of the backups all go on waiting.
pub(in crate::vault) fn follow_before_backup(
    vault_dir: &Path,
    vault_id: &str,
    stopped: &dyn Fn() -> bool,
) {
    if still_waiting(vault_dir, vault_id).is_empty() {
        return;
    }
    if let Ok(_held) = hold_backups(vault_dir, stopped, || Ok(true)) {
        follow_waiting(vault_dir, vault_id, false, stopped);
    }
}

/// Move what waits of the vault `vault_id` for the name of another one, while
/// nothing works on its backups: the folders that go on waiting.
pub(in crate::vault) fn follow_now(root: &DataFolder, vault_id: &str) -> Vec<WaitingFolder> {
    let Ok(vault_dir) = root.vault_dir(vault_id) else {
        return Vec::new();
    };
    let moved = try_with_vault_dir_lock(&vault_dir, || {
        if is_vault_closing_at(&vault_dir) {
            return Err(UprivError::VaultBusy);
        }
        let _process = hold_vault(root, vault_id)?;
        let _held = BackupsFollowGuard::enter(&vault_dir)?.ok_or(UprivError::BackupInUse)?;
        Ok(follow_waiting(&vault_dir, vault_id, false, &|| false))
    });
    moved.unwrap_or_else(|_| still_waiting(&vault_dir, vault_id))
}

/// Hold the vault's backups once no other move of them runs and `is_alone`
/// says nothing writes them. Never waits with the hold taken: what it waits
/// for may be waiting for that hold.
fn hold_backups(
    vault_dir: &Path,
    stopped: &dyn Fn() -> bool,
    is_alone: impl Fn() -> Result<bool>,
) -> Result<BackupsFollowGuard> {
    loop {
        if stopped() {
            return Err(UprivError::JobStopped);
        }
        if let Some(held) = BackupsFollowGuard::enter(vault_dir)? {
            if is_alone()? {
                return Ok(held);
            }
        }
        std::thread::sleep(HOLD_PAUSE);
    }
}

/// The folders of this device that wait for the name `vault_id`, by the record
/// alone, as the app shows them.
pub(in crate::vault) fn folders_waiting(vault_dir: &Path, vault_id: &str) -> Vec<String> {
    shown(&still_waiting(vault_dir, vault_id))
}

fn shown(waiting: &[WaitingFolder]) -> Vec<String> {
    waiting
        .iter()
        .map(|waiting| waiting.folder.shown_path())
        .collect()
}

/// The folders of this device that wait, by the record alone.
fn still_waiting(vault_dir: &Path, vault_id: &str) -> Vec<WaitingFolder> {
    let Ok(Some(saved)) = load_vault_persistence_readonly(vault_dir) else {
        return Vec::new();
    };
    let waiting = saved.waiting_here(vault_id);
    waiting
        .map(|folder| waits(folder, FolderWait::NotRenamed))
        .collect()
}

fn waits(folder: &BackupFolderRef, why: FolderWait) -> WaitingFolder {
    WaitingFolder {
        folder: folder.clone(),
        why,
    }
}

/// The folder in use, by the name the vault had before, when no record names
/// it: a vault made from a backup of itself finds its earlier backups there
/// before it writes one of its own.
fn folder_not_on_record(
    root: &DataFolder,
    vault_dir: &Path,
    vault_id: &str,
    previous_id: &str,
    stopped: &dyn Fn() -> bool,
) -> Option<BackupFolderRef> {
    let in_use = folder_in_use(
        root,
        vault_id,
        vault_dir,
        FOLDER_SWITCH_CHECK_LIMIT,
        stopped,
    );
    let target = in_use.target;
    if target.is_default() {
        return None;
    }
    let dir = target.upriv_folder.join(previous_id);
    let mut saved = load_or_new_record(vault_dir, vault_id).ok()?;
    let is_there = |folder: &BackupFolderRef| folder.is_at(&dir, target.id());
    if previous_id == vault_id || saved.backup_folders.iter().any(is_there) {
        return None;
    }
    let reference = saved.folder_ref_for(&dir, target.id());
    saved.folder(&reference).cloned()
}

/// Move each folder that waits, in the hold of the caller. The folders that go
/// on waiting are the answer.
fn follow_waiting(
    vault_dir: &Path,
    vault_id: &str,
    take_others: bool,
    stopped: &dyn Fn() -> bool,
) -> Vec<WaitingFolder> {
    // A drive with another letter, or a folder another device renamed, is
    // settled in the record first.
    let Ok(Some(saved)) = load_persistence_following(vault_dir, None) else {
        return still_waiting(vault_dir, vault_id);
    };
    let mut waiting = Vec::new();
    let mut moved = 0usize;
    for folder in saved.waiting_here(vault_id) {
        let follow = Follow {
            vault_dir,
            vault_id,
            folder,
            stopped,
        };
        match follow.run(take_others) {
            Ok(None) => moved += 1,
            Ok(Some(why)) => waiting.push(waits(folder, why)),
            Err(error) => {
                follow.log_failure(&error);
                waiting.push(waits(folder, FolderWait::NotRenamed));
            }
        }
    }
    if moved + waiting.len() > 0 {
        log_event(
            LogLevel::Info,
            "backup_folders_followed",
            &[
                ("id", vault_id),
                ("moved", moved.to_string().as_str()),
                ("waiting", waiting.len().to_string().as_str()),
            ],
        );
    }
    waiting
}

/// One folder that takes the vault's name.
struct Follow<'a> {
    vault_dir: &'a Path,
    vault_id: &'a str,
    folder: &'a BackupFolderRef,
    stopped: &'a dyn Fn() -> bool,
}

/// The zips of a folder that waits.
#[derive(Default)]
struct ZipsThere {
    /// The ones on record there, each with when it was written.
    recorded: Vec<(bool, String, String)>,
    /// This vault's, written by a data folder whose record is another one.
    others: Vec<(bool, String)>,
    /// Something else: another vault's zip, a file that does not say.
    strange: bool,
}

impl Follow<'_> {
    /// Move the folder, and have the record name it. `Some` when it goes on
    /// waiting, as it does after an error: nothing moved then.
    fn run(&self, take_others: bool) -> Result<Option<FolderWait>> {
        let Some(from) = self.folder.candidate() else {
            return Ok(Some(FolderWait::Away));
        };
        if !self.answers(&from) {
            return Ok(Some(FolderWait::Away));
        }
        let id = self.folder.id.as_deref();
        let upriv_folder = upriv_folder_of(&from);
        let to = upriv_folder.join(self.vault_id);
        check_backup_dirs(&from)?;
        check_backup_dirs(&to)?;
        if !can_hold_name(upriv_folder, self.vault_id) {
            return Ok(Some(FolderWait::NotRenamed));
        }
        discard_listed_partials(self.vault_dir, &from, id);
        let saved = load_or_new_record(self.vault_dir, self.vault_id)?;
        let refs = saved.refs_of(self.folder);
        // What a zip not finished yet, or one whose delete is not, names is
        // found by its folder's path.
        let unfinished = |zip: &WrittenZip| zip.pending.is_some() && refs.contains(&zip.folder);
        if saved.backups_written.iter().any(unfinished)
            || (saved.backups_deleting.iter()).any(|zip| refs.contains(&zip.folder))
        {
            return Ok(Some(FolderWait::NotRenamed));
        }
        let there = self.zips_there(&from, &saved, &refs)?;
        if refs.is_empty() && there.others.is_empty() {
            return Ok(None);
        }
        remove_empty_backup_folder(&to);
        let is_free = entry_kind(&to).is_err_and(|error| error.kind() == ErrorKind::NotFound);
        let stay = if take_others { 0 } else { there.others.len() };
        self.ensure_running()?;
        let moved = if is_free && !there.strange && stay == 0 {
            MovedBackups::whole(&from, &to)?
        } else {
            let recorded = there.recorded.into_iter();
            let recorded = recorded.map(|(pinned, name, at)| (pinned, name, Some(at)));
            let others = there.others.into_iter().filter(|_| take_others);
            let zips = recorded.chain(others.map(|(pinned, name)| (pinned, name, None)));
            self.move_zips(&from, &to, zips.collect())?
        };
        if let Err(error) = self.record(&refs, &moved) {
            let _ = moved.undo();
            return Err(error);
        }
        remove_empty_backup_folder(&from);
        if stay > 0 {
            let display_name = load_vault_settings(self.vault_dir)
                .ok()
                .map(|settings| settings.vault.display_name);
            let vault = NoticeVault {
                id: self.vault_id,
                name: display_name.as_deref(),
            };
            note_backups_stayed(vault, crate::host_fs::path_text(&from), stay);
        }
        Ok(None)
    }

    /// Of a folder with no zip on record, which nothing goes back to later:
    /// the backups the person took go, and the ones that stay are told.
    fn leave_or_take(&self, take_others: bool) {
        if let Err(error) = self.run(take_others) {
            self.log_failure(&error);
            if take_others {
                let _ = self.run(false);
            }
        }
    }

    fn log_failure(&self, error: &UprivError) {
        if matches!(error, UprivError::JobStopped) {
            return;
        }
        let class = classify_write_failure(error);
        log_event(
            LogLevel::Warn,
            "backup_folder_follow_failed",
            &[
                ("id", self.vault_id),
                ("reason", class.reason),
                ("kind", class.kind),
            ],
        );
    }

    fn ensure_running(&self) -> Result<()> {
        if (self.stopped)() {
            return Err(UprivError::JobStopped);
        }
        Ok(())
    }

    /// The folder is there, and no other drive took its place.
    fn answers(&self, dir: &Path) -> bool {
        let id = self.folder.id.as_deref();
        let upriv_folder = upriv_folder_of(dir);
        if id.is_some_and(|id| away_or_another(upriv_folder, id)) {
            return false;
        }
        let kind = CheckKind::of("backup_folder_follows", format!("{dir:?}"));
        let folder = dir.to_path_buf();
        within_limit_unless(
            upriv_folder,
            kind,
            FOLDER_SWITCH_CHECK_LIMIT,
            self.stopped,
            move || folder.host_is_dir(),
        )
        .unwrap_or(false)
    }

    /// Every zip of `from`, by whose it is. A folder that does not list in
    /// full is the error: a zip nobody saw would go, or stay, unasked.
    fn zips_there(
        &self,
        from: &Path,
        saved: &VaultPersistence,
        refs: &HashSet<String>,
    ) -> Result<ZipsThere> {
        let identity = crate::store::vault_identity(&self.vault_dir.join(STORE_DIR_NAME));
        let mut there = ZipsThere::default();
        for (at, saves) in zips_dirs(from) {
            let entries = match crate::host_fs::read_dir(&at) {
                Ok(entries) => entries,
                Err(error) if error.kind() == ErrorKind::NotFound => continue,
                Err(error) => return Err(error.into()),
            };
            for entry in entries {
                self.ensure_running()?;
                let entry = entry?;
                if !entry.file_type()?.host_is_file() {
                    continue;
                }
                let path = entry.path();
                let name = entry.file_name();
                let Some(name) = name.to_str() else {
                    there.strange = true;
                    continue;
                };
                if name.ends_with(SET_ASIDE_SUFFIX) || name.ends_with(".partial") {
                    there.strange = true;
                }
                if !is_zip_file_name(name) {
                    continue;
                }
                let on_record = saved.backups_written.iter().find(|zip| {
                    zip.name == name
                        && refs.contains(&zip.folder)
                        && !holds_another(&path, &zip.written_at)
                });
                if let Some(zip) = on_record {
                    let zip = (saves, name.to_owned(), zip.written_at.clone());
                    there.recorded.push(zip);
                    continue;
                }
                let is_ours = backup_zip_meta(&path).is_ok_and(|meta| {
                    let header = meta.and_then(|meta| meta.header);
                    header.is_some_and(|header| Some(header.content_identity) == identity)
                });
                if is_ours {
                    there.others.push((saves, name.to_owned()));
                } else {
                    there.strange = true;
                }
            }
        }
        Ok(there)
    }

    /// Move `zips` out of `from` into `to`, each under its name or the next
    /// free one. A stop, or a zip that does not move, puts all of them back.
    fn move_zips(
        &self,
        from: &Path,
        to: &Path,
        zips: Vec<(bool, String, Option<String>)>,
    ) -> Result<MovedBackups> {
        let mut renames = Renames::default();
        let mut went = Vec::with_capacity(zips.len());
        let gone = zips
            .into_iter()
            .try_for_each(|(pinned, was, written_at)| {
                self.ensure_running()?;
                let into = make_zips_dir(to, pinned)?;
                let src = zips_dir(from, pinned).join(&was);
                let (vault, id) = (self.vault_dir, self.vault_id);
                let now = rename_to_free(&mut renames, vault, id, &src, to, &into, &was)?;
                renames.names_changed_below(upriv_folder_of(to), &into);
                went.push(MovedZip {
                    pinned,
                    was: was.into(),
                    now: now.into(),
                    written_at,
                });
                Ok(())
            })
            .and_then(|()| renames.flush());
        MovedBackups::zips(from, to, went).kept_if(gone)
    }

    /// Every record of the folder names it by the vault's name, those of other
    /// devices too, and each zip on record by the name it has there.
    fn record(&self, refs: &HashSet<String>, moved: &MovedBackups) -> Result<()> {
        if refs.is_empty() {
            return Ok(());
        }
        update_vault_persistence(self.vault_dir, self.vault_id, |saved| {
            for zip in &mut saved.backups_written {
                if !refs.contains(&zip.folder) {
                    continue;
                }
                if let Some(name) = moved.name_of(&zip.name, &zip.written_at) {
                    zip.name = name;
                }
            }
            for folder in &mut saved.backup_folders {
                if refs.contains(&folder.reference) {
                    folder.follow_rename(self.vault_id);
                }
            }
        })
    }
}

/// A vault's backups, taken from `from`, the folder of its earlier id, to `to`,
/// the folder of its new one.
pub(in crate::vault) struct MovedBackups {
    from: PathBuf,
    to: PathBuf,
    went: Went,
}

/// What a [`MovedBackups`] moved.
enum Went {
    /// `from` itself.
    Folder,
    /// Files out of it.
    Zips(Vec<MovedZip>),
}

/// A file that went from `saves/` or `rotating/` of one folder to the same
/// place in the other.
struct MovedZip {
    pinned: bool,
    was: OsString,
    now: OsString,
    /// Of a zip on record in a folder that waited: when it was written.
    written_at: Option<String>,
}

impl MovedBackups {
    /// Take the vault's backups beside `.upriv` from `from` to `to`, where at
    /// most a folder with nothing of the person's is
    /// ([`holds_nothing_of_the_persons`]). The folder goes whole, except while
    /// it holds a backup of another vault too: then only this vault's files
    /// go. A move that fails is undone, and a folder that does not list in
    /// full is not moved: its zips could be another vault's.
    pub(in crate::vault) fn follow(vault_dir: &Path, from: &Path, to: &Path) -> Result<Self> {
        if !from.host_is_dir() {
            return Ok(Self::zips(from, to, Vec::new()));
        }
        let identity = crate::store::vault_identity(&vault_dir.join(crate::paths::STORE_DIR_NAME));
        let there = data_folder_zips_in(from.to_path_buf(), vault_dir, identity, false)?;
        if let Some(kind) = there.unlisted {
            return Err(std::io::Error::from(kind).into());
        }
        remove_empty_backup_folder(to);
        if !there.shared {
            return Self::whole(from, to);
        }
        let saves = zips_dir(from, true);
        let mut renames = Renames::default();
        let mut went = Vec::with_capacity(there.targets.len());
        let gone = there
            .targets
            .iter()
            .filter_map(|zip| Some((zip.parent() == Some(saves.as_path()), zip.file_name()?)))
            .try_for_each(|(pinned, file)| {
                let zip = MovedZip {
                    pinned,
                    was: file.to_os_string(),
                    now: file.to_os_string(),
                    written_at: None,
                };
                zip.rename(from, &zip.was, to, &zip.now, &mut renames)?;
                went.push(zip);
                Ok(())
            })
            .and_then(|()| renames.flush());
        let moved = Self::zips(from, to, went).kept_if(gone)?;
        remove_empty_zips_dirs(from);
        Ok(moved)
    }

    fn zips(from: &Path, to: &Path, went: Vec<MovedZip>) -> Self {
        Self {
            from: from.to_path_buf(),
            to: to.to_path_buf(),
            went: Went::Zips(went),
        }
    }

    /// Rename the folder itself. One that has the new name but may not be on
    /// the disk by it goes back.
    fn whole(from: &Path, to: &Path) -> Result<Self> {
        let moved = Self {
            from: from.to_path_buf(),
            to: to.to_path_buf(),
            went: Went::Folder,
        };
        match rename_durable(from, to) {
            Ok(()) => Ok(moved),
            Err(error) => {
                if matches!(error, RenameError::Unflushed(_)) {
                    let _ = moved.undo();
                }
                Err(error.into())
            }
        }
    }

    /// This move, or with an error of it everything put back.
    fn kept_if(self, moved: Result<()>) -> Result<Self> {
        match moved {
            Ok(()) => Ok(self),
            Err(error) => {
                let _ = self.undo();
                Err(error)
            }
        }
    }

    /// The name in the new folder of the zip on record as `name`, written at
    /// `written_at`, when it is another one.
    fn name_of(&self, name: &str, written_at: &str) -> Option<String> {
        let Went::Zips(zips) = &self.went else {
            return None;
        };
        zips.iter()
            .find(|zip| zip.was == *name && zip.written_at.as_deref() == Some(written_at))
            .and_then(|zip| zip.now.to_str())
            .map(str::to_owned)
    }

    /// Put everything back, the last file first. The first failure is the
    /// answer, and the rest still go back.
    pub(in crate::vault) fn undo(self) -> Result<()> {
        let Self { from, to, went } = self;
        let zips = match went {
            Went::Folder => return Ok(rename_durable(&to, &from)?),
            Went::Zips(zips) => zips,
        };
        let mut renames = Renames::default();
        let mut result = Ok(());
        for zip in zips.iter().rev() {
            result = result.and(zip.rename(&to, &zip.now, &from, &zip.was, &mut renames));
        }
        result = result.and(renames.flush());
        remove_empty_backup_folder(&to);
        result
    }
}

impl MovedZip {
    /// Rename `file` of `from` to `name` in the same place of `to`, made when
    /// it is missing.
    fn rename(
        &self,
        from: &Path,
        file: &OsStr,
        to: &Path,
        name: &OsStr,
        renames: &mut Renames,
    ) -> Result<()> {
        let into = make_zips_dir(to, self.pinned)?;
        renames.name_changed(to);
        renames.name_changed(&into);
        renames
            .rename(&zips_dir(from, self.pinned).join(file), &into.join(name))
            .map_err(refused)
    }
}
