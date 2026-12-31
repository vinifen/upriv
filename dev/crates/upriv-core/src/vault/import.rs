//! Make a new vault that is a copy of one, without its password: the vault a
//! chosen `.zip` or folder holds (`super::found_vault`), or a backup, named by
//! its key (`super::backup`).
//!
//! What cannot become a vault is refused before the new vault's folder exists:
//! no vault in what was chosen, a header a newer Upriv wrote, or no room for
//! its files. After that, a problem costs only what it touches. A damaged part
//! of the vault's files comes in as far as it reads, and the first unlock and
//! the check after it mark the file it belongs to. A backup that does not come
//! in is left out. The answer counts both. Only a failure of what was chosen
//! as a whole, a failed write, and a stop end the copy.

use std::cell::Cell;
use std::collections::BTreeSet;
use std::io::{Read, Seek};
use std::path::{Path, PathBuf};

use zip::ZipArchive;

use crate::error::{ImportBlockReason, Result, UprivError};
use crate::folder_list::backup_dirs::zips_dir;
use crate::held_folder::HeldFolder;
use crate::host_fs::{folder_identity, File, HostFsQuery};
use crate::logging::{log_event, LogLevel};
use crate::paths::{display_name_to_vault_id, slug_id_is_valid, DataFolder, STORE_DIR_NAME};
use crate::session::{with_vault_dir_lock, BackupReadGuard, Job, JobKind};
use crate::settings::{save_vault_settings, taken_vault_ids, VaultSettings};
use crate::store::{
    blob_file_id, content_hash_hex, ensure_danger_notice, inspect_header_versions, vault_identity,
    VaultStorage, DATA_DIR_NAME,
};

use super::archive_import::{archive_invalid, open_archive, zip_error, NotedSource, SizedEntry};
use super::backup::{hold_backup_zip, split_backup_locator};
use super::carried_backups::{
    clear_published_marker, prepare_external_saves, publish_staged, remove_staged,
    stage_carried_backups, staging_dir,
};
use super::carried_settings::parse_carried_vault_settings;
use super::create::{claim_new_vault_dir, fresh_marks, ClaimedDir, NewVault};
use super::data_folder_export::vault_dirs;
use super::export::{hold_closed_vault, with_held_vault, ClosedVaultUse};
use super::folder_vault::{look_into, ChosenFolder};
use super::found_vault::{in_zip, Found};
use super::meta_folder::SETTINGS_MAX_BYTES;
use super::new_files::{flush_folders, NewFiles};
use super::os_import::{
    drive_file_limit, ensure_free_bytes, Blocked, BlockedItems, ChosenItem, ChosenName,
};
use super::persistence::{backup_written_at, save_vault_persistence, VaultPersistence, WrittenZip};
use super::unfinished::{forget_import, record_import};
use super::unread::GapReader;
use super::vault_source::{
    header_effort, total_size, SourceFile, VaultFiles, VaultSource, ZipVault,
};
use super::zip_io::{buffered_zip_reader, copy_through, PacedFile, ZIP_COPY_BUFFER};
use crate::settings::VAULT_SETTINGS_FILE_NAME;

/// A vault copied into this data folder, and what did not come in whole.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImportedStore {
    pub id: String,
    /// The encrypted parts of its files that are damaged in what was chosen.
    pub parts_damaged: usize,
    /// The backups it carries that did not come in.
    pub backups_left_out: usize,
}

/// The locator `backup:<vault id>/<key>`: the backup a new vault is made
/// from, by the vault whose backup it is and its key
/// (`<folder>/rotating/<file>` or `<folder>/saves/<file>`). Anything else is
/// no locator.
fn parse_backup_import_path(path: &str) -> Option<(String, String)> {
    let (id, key) = path.strip_prefix(BACKUP_LOCATOR_PREFIX)?.split_once('/')?;
    if !crate::paths::slug_id_is_valid(id) {
        return None;
    }
    split_backup_locator(key).map(|key| (id.to_string(), key))
}

/// What starts a backup's locator ([`parse_backup_import_path`]).
const BACKUP_LOCATOR_PREFIX: &str = "backup:";

/// A chosen `.zip`, open. A backup is held while this lives, so no delete
/// overwrites it while it is read.
pub(super) struct ChosenZip {
    pub(super) file: GapReader,
    pub(super) len: u64,
    /// Its file name.
    name: String,
    _reading: Option<BackupReadGuard>,
}

impl ChosenZip {
    /// `source` is an absolute path, or a backup's locator
    /// ([`parse_backup_import_path`]).
    pub(super) fn open(root: &DataFolder, source: &str) -> Result<Self> {
        let (reading, path) = match parse_backup_import_path(source) {
            Some((id, key)) => {
                let (reading, zip) = hold_backup_zip(root, &id, &key)?;
                (Some(reading), zip)
            }
            None => (None, PathBuf::from(source)),
        };
        let (file, len) = open_archive(&path)?;
        let name = path.file_name().unwrap_or(path.as_os_str());
        Ok(Self {
            file,
            len,
            name: name.to_string_lossy().into_owned(),
            _reading: reading,
        })
    }
}

/// Make a new vault that is a copy of the one `source` names, a `.zip`, a
/// folder, or a backup's locator ([`parse_backup_import_path`]), as the job
/// `job_id`. `name` is a folder's, when its path does not end in it
/// ([`ChosenItem::name`]). With `keep_backups`, the backups it carries join
/// `saves/` in the first of the new vault's backup folders that answers.
pub fn import_store(
    root: &DataFolder,
    settings: VaultSettings,
    source: &str,
    name: Option<&str>,
    keep_backups: bool,
    job_id: &str,
) -> Result<ImportedStore> {
    let vault_id = settings.vault.id.clone();
    Job::run(job_id, JobKind::VaultImport, Some(&vault_id), |job| {
        let path = Path::new(source);
        if path.host_is_dir() {
            return copy_from_folder(root, settings, ChosenItem { path, name }, keep_backups, job);
        }
        let chosen = ChosenZip::open(root, source)?;
        let reader = buffered_zip_reader(chosen.file)?;
        copy_from_zip(
            root,
            settings,
            reader,
            chosen.len,
            &chosen.name,
            keep_backups,
            job,
        )
    })
}

/// [`import_store`] of a `.zip` in memory.
#[cfg(test)]
pub(super) fn import_store_zip(
    root: &DataFolder,
    settings: VaultSettings,
    zip_bytes: &[u8],
    keep_backups: bool,
    job_id: &str,
) -> Result<ImportedStore> {
    let vault_id = settings.vault.id.clone();
    let len = zip_bytes.len() as u64;
    let reader = std::io::Cursor::new(zip_bytes);
    Job::run(job_id, JobKind::VaultImport, Some(&vault_id), |job| {
        copy_from_zip(root, settings, reader, len, "Notes.zip", keep_backups, job)
    })
}

/// Copy the vault in the `.zip` of `len` bytes that `reader` reads and the
/// person knows as `chosen`.
fn copy_from_zip<R: Read + Seek>(
    root: &DataFolder,
    settings: VaultSettings,
    reader: R,
    len: u64,
    chosen: &str,
    keep_backups: bool,
    job: &Job,
) -> Result<ImportedStore> {
    let source_failed = Cell::new(false);
    let reader = job.progress_reader(NotedSource::new(reader, &source_failed));
    let archive = ZipArchive::new(reader).map_err(|error| zip_error(error, &source_failed))?;
    let Found::Vault(found) = in_zip(&archive) else {
        return Err(archive_invalid("this .zip holds no vault"));
    };
    let mut vault = ZipVault::new(archive, &source_failed, found, len);
    copy_vault(root, settings, &mut vault, chosen, keep_backups, job)
}

/// Copy the vault in the folder `chosen`. One of this data folder's own is
/// held closed while it is read, by its mark alone: the copy takes the
/// registry's lock, and a rename that holds that one waits for the folder's.
fn copy_from_folder(
    root: &DataFolder,
    settings: VaultSettings,
    chosen: ChosenItem<'_>,
    keep_backups: bool,
    job: &Job,
) -> Result<ImportedStore> {
    let ChosenFolder::Vault(mut vault) = look_into(chosen, job)? else {
        return Err(archive_invalid("this folder holds no vault"));
    };
    let hold = own_vault_at(root, vault.store())?
        .map(|id| hold_closed_vault(root, &id, ClosedVaultUse::Store))
        .transpose()?;
    if let Some(hold) = &hold {
        // Work that took the folder's lock before the mark ends here, and work
        // that takes it later finds the mark.
        with_held_vault(hold, || Ok(()))?;
    }
    let (name, ..) = ChosenName::Kept(chosen.name).of(chosen.path);
    copy_vault(root, settings, &mut vault, &name, keep_backups, job)
}

/// The vault of this data folder whose `store/` is the folder `store`,
/// whichever way led there.
fn own_vault_at(root: &DataFolder, store: &Path) -> Result<Option<String>> {
    let chosen = folder_identity(store)?;
    let is_chosen = |dir: &PathBuf| {
        folder_identity(&dir.join(STORE_DIR_NAME)).is_ok_and(|identity| identity == chosen)
    };
    let dir = vault_dirs(&root.vaults_dir())?.into_iter().find(is_chosen);
    let id = dir.and_then(|dir| Some(dir.file_name()?.to_str()?.to_string()));
    Ok(id.filter(|id| slug_id_is_valid(id)))
}

/// Copy the vault `source` reads into a new one. What refuses it is asked
/// here, before the new vault's folder exists.
fn copy_vault<S: VaultSource>(
    root: &DataFolder,
    mut settings: VaultSettings,
    source: &mut S,
    chosen: &str,
    keep_backups: bool,
    job: &Job,
) -> Result<ImportedStore> {
    header_effort(source)?;
    // The copy keeps the storage value sealed in its index, which only its
    // password could change, so the new `vault_settings.toml` holds the copy of it
    // the source carries, whatever `settings` says. One that disagrees with the
    // sealed value meets a reset at the first open.
    settings.storage = carried_storage(source);
    let mut files = source.files()?;
    job.ensure_running()?;
    ensure_vault_fits(root, &files.store, chosen)?;
    if !keep_backups {
        files.backups.clear();
    }
    job.set_total(source.bytes_to_read(&files));
    make_vault(root, settings, source, &files, job)
}

/// The storage value in the settings the vault carries. Settings that are not
/// there, do not read, or are a newer Upriv's carry the default.
fn carried_storage<S: VaultSource>(source: &mut S) -> VaultStorage {
    source
        .read_small(VAULT_SETTINGS_FILE_NAME, SETTINGS_MAX_BYTES)
        .and_then(|bytes| parse_carried_vault_settings(&bytes).ok())
        .map(|carried| carried.settings.storage)
        .unwrap_or_default()
}

/// Refuse a vault whose files do not fit on the data folder's drive: one of
/// them as one file, or all of them together. `chosen` is what the person
/// knows it as.
fn ensure_vault_fits<P>(root: &DataFolder, files: &[SourceFile<P>], chosen: &str) -> Result<()> {
    let holds_each = |limit| files.iter().all(|file| file.size <= limit);
    if !drive_file_limit(&root.vaults_dir()).is_none_or(holds_each) {
        let mut blocked = Blocked::default();
        blocked.add(chosen.to_string(), ImportBlockReason::TooLarge);
        blocked.whole = true;
        blocked.ask(BlockedItems::Refuse)?;
    }
    ensure_free_bytes(root, total_size(files))
}

fn prepare_imported_id(root: &DataFolder, settings: &mut VaultSettings) -> Result<String> {
    settings.vault.display_name =
        crate::settings::vault_settings::normalize_and_validate_display_name(
            &settings.vault.display_name,
        )?;
    let mut existing: Vec<String> = taken_vault_ids(root)?.into_iter().collect();
    existing.sort();
    if settings.vault.id.trim().is_empty() {
        settings.vault.id = display_name_to_vault_id(&settings.vault.display_name, &existing);
    }
    let id = settings.vault.id.trim().to_string();
    settings.vault.id = id.clone();
    Ok(id)
}

/// Make the new vault and copy `files` of `source` into it while `job` runs.
/// A failure or a stop removes its folder; a crash leaves it recorded as
/// unfinished, and the next launch removes it.
///
/// The backups wait in a staging folder, which a stop still takes back. The
/// record that calls the vault whole is written before they are published, so
/// the launch sweep can finish publishing them after an interruption.
fn make_vault<S: VaultSource>(
    root: &DataFolder,
    mut settings: VaultSettings,
    source: &mut S,
    files: &VaultFiles<S::Place>,
    job: &Job,
) -> Result<ImportedStore> {
    // A copied store is whole once its copy lands; until then the record
    // below covers it, and a cut-off copy is removed.
    fresh_marks(&mut settings, NewVault::Complete);
    let id = prepare_imported_id(root, &mut settings)?;
    let dest = root.vault_dir(&id)?;
    crate::host_fs::create_dir_all_private(root.vaults_dir())?;
    let ClaimedDir {
        folder,
        _preparing,
        _held,
    } = claim_new_vault_dir(root, &id, &dest)?;
    let imported = with_vault_dir_lock(&dest, || {
        // Where the backups wait, with the token of this import.
        let mut waiting: Option<(BackupPlace, String)> = None;
        let mut published = false;
        let created: Result<ImportedStore> = (|| {
            let token = record_import(root, &id, &dest)?;
            save_vault_settings(&dest, &settings)?;
            let store = dest.join(STORE_DIR_NAME);
            let damaged = copy_store(source, &files.store, &folder, &store, job)?;
            ensure_danger_notice(&store)?;
            inspect_header_versions(&store)?;
            if vault_identity(&store).is_none() {
                return Err(archive_invalid("nothing in it tells which vault it is"));
            }
            let mut staged = 0;
            if !files.backups.is_empty() {
                // A folder that cannot take them leaves them all out.
                if let Ok(place) = BackupPlace::first(root, &settings, &id, &dest) {
                    let (place, token) = waiting.insert((place, token));
                    staged =
                        stage_carried_backups(source, files, &store, &place.staging, token, job)?;
                }
            }
            folder.ensure_same()?;
            job.final_step()?;
            let name = settings.vault.display_name.clone();
            let hash = content_hash_hex(&store).ok();
            let mut record = VaultPersistence::closed(id.clone(), name, hash);
            record.note_changed_blobs(damaged.changed);
            let brought = waiting.as_ref().filter(|_| staged > 0);
            if let Some((place, _)) = brought {
                place.record_saves(&mut record, &id)?;
            }
            save_vault_persistence(&dest, &record)?;
            if let Some((place, token)) = brought {
                publish_staged(&place.staging, &place.backups, token)?;
                published = true;
            }
            Ok(ImportedStore {
                id: id.clone(),
                parts_damaged: damaged.count,
                backups_left_out: files.backups.len() - staged,
            })
        })();
        if let Some((place, token)) = &waiting {
            if published && clear_published_marker(&place.backups, token).is_err() {
                // Both the vault and backups are complete. Retry only marker cleanup.
                return created;
            }
            if created.is_err() {
                let _ = remove_staged(&place.staging, token);
            }
        }
        if created.is_ok() || folder.remove() {
            forget_import(root, &id, &dest);
        }
        created
    })?;
    crate::settings::app_settings::reconcile_devices(root);
    log_event(LogLevel::Info, "vault_imported", &[("id", id.as_str())]);
    log_count("import_parts_damaged", imported.parts_damaged);
    log_count("import_backups_left_out", imported.backups_left_out);
    Ok(imported)
}

fn log_count(event: &str, count: usize) {
    if count > 0 {
        let count = count.to_string();
        log_event(LogLevel::Warn, event, &[("count", count.as_str())]);
    }
}

/// The parts of `data/` that did not come in whole.
#[derive(Default)]
struct DamagedParts {
    count: usize,
    /// The ids of the files whose part came in as far as it reads, for the
    /// check after the first unlock. That unlock finds a part that is missing
    /// on its own.
    changed: Vec<String>,
}

/// Copy `files` of `source` into the new `store`, and put them on the disk
/// with the folders that name them. A part that is damaged comes in as far as
/// it reads, whatever its checksum: the rest of its file may still open, and
/// the part's own tags fail where it does not. `vault` is the new vault's
/// folder: nothing goes into another that takes its path meanwhile.
fn copy_store<S: VaultSource>(
    source: &mut S,
    files: &[SourceFile<S::Place>],
    vault: &HeldFolder,
    store: &Path,
    job: &Job,
) -> Result<DamagedParts> {
    let mut damaged = DamagedParts::default();
    let mut folders: BTreeSet<PathBuf> = BTreeSet::new();
    let mut new_files = NewFiles::default();
    let mut buf = vec![0u8; ZIP_COPY_BUFFER];
    for file in files {
        job.ensure_running()?;
        vault.ensure_same()?;
        let inside: PathBuf = file.name.split('/').collect();
        let path = store.join(&inside);
        let folder = path.parent().expect("a file of store/ is in a folder");
        if !folders.contains(folder) {
            crate::host_fs::create_dir_all_private(folder)?;
            let made = folder
                .ancestors()
                .take_while(|made| made.starts_with(store));
            folders.extend(made.map(Path::to_path_buf));
        }
        let (copy, failure) = copy_part(source, file, &path, &mut buf)?;
        if let Some(error) = failure {
            // A stop fails the read it cuts short.
            job.ensure_running()?;
            source.only_this_file(error)?;
            if inside.starts_with(DATA_DIR_NAME) {
                damaged.count += 1;
                let id = copy.as_ref().and_then(|_| blob_file_id(&path));
                damaged.changed.extend(id.map(str::to_string));
            }
        }
        if let Some(copy) = copy {
            new_files.add(copy, file.size, job)?;
        }
    }
    new_files.flush(job)?;
    flush_folders(folders)?;
    Ok(damaged)
}

/// Copy `file` to `path`, a new file, as far as it reads. Answers the new
/// file, or none when `file` does not open, and why the read failed. An error
/// is the write's.
fn copy_part<S: VaultSource>(
    source: &mut S,
    file: &SourceFile<S::Place>,
    path: &Path,
    buf: &mut [u8],
) -> Result<(Option<File>, Option<std::io::Error>)> {
    let mut reader = match source.open(file) {
        Ok(reader) => SizedEntry::new(reader, file.size),
        Err(error) => return Ok((None, Some(error))),
    };
    let created = crate::host_fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)?;
    let mut out = PacedFile::new(created);
    let failure = match copy_through(&mut reader, &mut out, buf) {
        Ok(_) => None,
        Err(error) if reader.failed() => Some(error),
        Err(error) => return Err(error.into()),
    };
    Ok((Some(out.into_file()), failure))
}

/// Where the backups a new vault brings go.
struct BackupPlace {
    /// The vault's backup folder.
    backups: PathBuf,
    /// Where they wait until the vault is whole.
    staging: PathBuf,
    /// The folder is a row's, outside the data folder.
    external: bool,
    /// The ID of the folder Upriv made in that row.
    folder_id: Option<String>,
}

impl BackupPlace {
    /// The first folder that can take a zip now, of the lists the wizard set
    /// for the vault `id` at `vault`.
    fn first(root: &DataFolder, settings: &VaultSettings, id: &str, vault: &Path) -> Result<Self> {
        use super::backup::check_backup_dirs;
        use super::backup_folder::{reach, ready_upriv_folder, targets_of};
        use crate::folder_probe::{FolderState, FOLDER_STATUS_CHECK_LIMIT};
        let app = crate::settings::load_app_settings_at(root.root())?
            .settings
            .backup_folders;
        let chain = targets_of(&app, &settings.backup.devices, id, vault);
        let mut first = FolderState::Refused;
        for at in 0..chain.len() {
            let limit = FOLDER_STATUS_CHECK_LIMIT;
            let (target, state) = reach(&chain, at, None, limit, &|| false);
            if at == 0 {
                first = state;
            }
            if !state.is_ok() {
                continue;
            }
            if target.is_default() {
                return Ok(Self {
                    backups: root.backups_dir(id)?,
                    staging: staging_dir(root, id)?,
                    external: false,
                    folder_id: None,
                });
            }
            let folder_id = ready_upriv_folder(&target, &chain);
            let backups = target.dir;
            check_backup_dirs(&backups)?;
            crate::host_fs::create_dir_all_private(&backups)?;
            check_backup_dirs(&backups)?;
            return Ok(Self {
                staging: backups.join(format!(".{id}.importing")),
                backups,
                external: true,
                folder_id,
            });
        }
        Err(UprivError::BackupUnavailable(first))
    }

    /// Name each staged save in `record`, the new vault `id`'s, when the
    /// folder is outside the data folder: only the record leads to it there.
    fn record_saves(&self, record: &mut VaultPersistence, id: &str) -> Result<()> {
        if !self.external {
            return Ok(());
        }
        record.backup_folder_id = Some(id.to_string());
        let folder = record.folder_ref_for(&self.backups, self.folder_id.as_deref());
        for name in prepare_external_saves(&self.staging, &self.backups)? {
            let staged = zips_dir(&self.staging, true).join(&name);
            record.backups_written.push(WrittenZip {
                written_at: backup_written_at(&staged)?
                    .ok_or_else(|| UprivError::VaultPathNotFound(name.clone()))?,
                pending: None,
                name,
                folder: folder.clone(),
                index_hash: None,
                damaged: Vec::new(),
            });
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use super::*;
    use crate::settings::load_vault_settings;
    use crate::store::{
        VaultPlainFiles, VaultStorageMode, HEADER_COPY_FILE_NAME, HEADER_DIR_NAME,
        HEADER_FILE_NAME, INDEX_COPY_FILE_NAME, INDEX_DIR_NAME, INDEX_FILE_NAME, KEY_COPY_LEN,
    };
    use crate::test_support::{
        data_folder_with, quiet_settings, test_job_id, vault_files, WatchedSource, ZipBytes,
        FAST_KDF,
    };
    use crate::vault::os_import::{with_file_limit, with_free_bytes};
    use crate::vault::{
        close_vault, create_vault, delete_backups, delete_vault, export_store_zip, fs_problems,
        fs_write_file, list_backups, load_vault_persistence, open_vault, probe_import_folder,
        rebuild_vault, save_backup_now, update_blobs, ImportProbeKind, StoreExportInclude,
    };

    const PW: &[u8] = b"pass-word-ok";

    /// The closed vault `notes` with `files`, which writes no backup of its
    /// own.
    fn notes_with(root: &DataFolder, files: &[(&str, &[u8])]) {
        create_vault(root, quiet_settings("notes", "Notes"), PW, FAST_KDF).unwrap();
        open_vault(root, "notes", PW).unwrap();
        for (path, body) in files {
            fs_write_file(root, "notes", &format!("/{path}"), body).unwrap();
        }
        close_vault(root, "notes").unwrap();
    }

    /// The `.zip` an export of the vault `notes` writes.
    fn exported(root: &DataFolder, include: StoreExportInclude) -> ZipBytes {
        let out = tempfile::tempdir().unwrap();
        let zip = export_store_zip(root, "notes", include, out.path(), &test_job_id()).unwrap();
        ZipBytes(crate::host_fs::read(&zip.path).unwrap())
    }

    /// A backup of the vault `notes`, by its locator.
    fn backed_up(root: &DataFolder) -> String {
        let saved = save_backup_now(root, "notes", &test_job_id()).unwrap();
        format!("{BACKUP_LOCATOR_PREFIX}notes/{}", saved.entry.key)
    }

    /// Make the vault `copy` from `zip`.
    fn copy(root: &DataFolder, zip: &ZipBytes) -> Result<ImportedStore> {
        let settings = quiet_settings("copy", "Copy");
        import_store_zip(root, settings, &zip.0, false, &test_job_id())
    }

    fn whole(id: &str) -> ImportedStore {
        ImportedStore {
            id: id.into(),
            parts_damaged: 0,
            backups_left_out: 0,
        }
    }

    /// Nothing is left of the vault `copy`, nor of its record.
    fn nothing_left(root: &DataFolder) -> bool {
        let state = crate::runtime_state::load_runtime_state(root).unwrap();
        let gone = |path: &Path| crate::host_fs::symlink_metadata(path).is_err();
        state.unfinished_creates.is_empty()
            && gone(&root.vault_dir("copy").unwrap())
            && gone(&root.backups_dir("copy").unwrap())
            && gone(&staging_dir(root, "copy").unwrap())
    }

    #[test]
    fn a_backup_locator_names_a_backup_by_its_vault_and_key() {
        assert_eq!(
            parse_backup_import_path("backup:notes/data/rotating/20260528120000-notes.zip"),
            Some((
                "notes".into(),
                "data/rotating/20260528120000-notes.zip".into()
            ))
        );
        assert_eq!(
            parse_backup_import_path("backup:notes/f2/saves/Trip.zip"),
            Some(("notes".into(), "f2/saves/Trip.zip".into()))
        );
        // A backup is known by what it holds, so any zip file name is a key.
        assert_eq!(
            parse_backup_import_path("backup:notes/data/saves/notes.zip"),
            Some(("notes".into(), "data/saves/notes.zip".into()))
        );
        assert_eq!(
            parse_backup_import_path("backup:notes/app-2/rotating/20260528120000-notes.zip"),
            Some((
                "notes".into(),
                "app-2/rotating/20260528120000-notes.zip".into()
            ))
        );
        // A name whose id was cut to fit its folder.
        assert_eq!(
            parse_backup_import_path("backup:notes/data/rotating/20260528120000.zip"),
            Some(("notes".into(), "data/rotating/20260528120000.zip".into()))
        );
        for refused in [
            "backup:notes/20260528120000-notes.zip",
            "backup:notes/data/20260528120000-notes.zip",
            "backup:notes/data/other/20260528120000-notes.zip",
            "backup:notes/data/rotating/CON.zip",
            "backup:notes/data/rotating/notes.txt",
            "backup:notes/elsewhere/rotating/20260528120000-notes.zip",
            "backup:notes/data/saves/saves/20260528120000-notes.zip",
            "backup:../data/rotating/20260528120000-notes.zip",
            "backup:Notes/data/rotating/20260528120000-notes.zip",
            "/tmp/backup:notes/data/rotating/20260528120000-notes.zip",
            "/tmp/Notes.zip",
        ] {
            assert_eq!(parse_backup_import_path(refused), None, "{refused}");
        }
    }

    /// A backup's copy is the vault, byte for byte, with a list of positions
    /// that names its own index, so its first open in a mode that overwrites
    /// notes no file rewritten. The vaults that are open meanwhile, its own
    /// included, change nothing.
    #[test]
    fn a_copy_holds_the_vaults_own_files_byte_for_byte() {
        let (_tmp, root) = data_folder_with(&[]);
        notes_with(&root, &[("a.txt", b"listed")]);
        let backup = backed_up(&root);
        let zip = exported(&root, StoreExportInclude::default());
        let store = crate::test_support::dir_bytes(&root.vault_store_dir("notes").unwrap());

        create_vault(&root, quiet_settings("other", "Other"), PW, FAST_KDF).unwrap();
        open_vault(&root, "other", PW).unwrap();
        open_vault(&root, "notes", PW).unwrap();
        let settings = quiet_settings("restored", "Restored");
        let restored = import_store(&root, settings, &backup, None, false, &test_job_id()).unwrap();
        assert_eq!(restored, whole("restored"));
        assert_eq!(copy(&root, &zip).unwrap(), whole("copy"));
        close_vault(&root, "notes").unwrap();
        close_vault(&root, "other").unwrap();

        for id in ["restored", "copy"] {
            let copied = root.vault_store_dir(id).unwrap();
            assert_eq!(crate::test_support::dir_bytes(&copied), store, "{id}");
            assert!(super::super::positions::read_in(&copied).is_some(), "{id}");
            open_vault(&root, id, PW).unwrap();
            let rewritten = crate::session::with_open_session(&root.vault_dir(id).unwrap(), |s| {
                Ok(s.index.rewritten.len())
            });
            assert_eq!(rewritten.unwrap(), 0, "{id}");
            close_vault(&root, id).unwrap();
            assert_eq!(
                vault_files(&root, id, PW)["a.txt"].as_deref(),
                Some(&b"listed"[..])
            );
        }
    }

    #[test]
    fn a_backup_being_copied_into_a_new_vault_is_held_until_the_copy_ends() {
        use std::cell::RefCell;
        use std::rc::Rc;

        let (_tmp, root) = data_folder_with(&[]);
        notes_with(&root, &[]);
        let backup = backed_up(&root);
        let (_, key) = parse_backup_import_path(&backup).unwrap();

        // Both deletes, asked while the copy writes its new vault.
        let refused = Rc::new(RefCell::new(None));
        let seen = Rc::clone(&refused);
        let (during, asked) = (root.clone(), key.clone());
        crate::paths::observe_atomic_writes(Some(Box::new(move || {
            if seen.borrow().is_some() {
                return;
            }
            let keys = std::slice::from_ref(&asked);
            let zip = delete_backups(&during, "notes", keys, false, &test_job_id());
            let vault = delete_vault(&during, "notes", Default::default(), false, &test_job_id());
            *seen.borrow_mut() = Some((
                matches!(zip, Err(UprivError::BackupInUse)),
                matches!(vault, Err(UprivError::VaultSettingsBusy { .. })),
            ));
        })));
        let settings = quiet_settings("copy", "Copy");
        let copied = import_store(&root, settings, &backup, None, false, &test_job_id());
        crate::paths::observe_atomic_writes(None);
        copied.unwrap();
        assert_eq!(*refused.borrow(), Some((true, true)));

        // Once the copy ends, the backup and its vault are free again.
        delete_backups(&root, "notes", &[key], false, &test_job_id()).unwrap();
        delete_vault(&root, "notes", Default::default(), false, &test_job_id()).unwrap();
    }

    /// What a person, a system, or a sync tool put beside the vault's own
    /// files stays out, one the zip reader does not open included.
    #[test]
    fn what_is_not_the_vaults_is_passed_over() {
        let (_tmp, root) = data_folder_with(&[]);
        notes_with(&root, &[("a.txt", b"alpha")]);
        let zip = exported(&root, StoreExportInclude::default());
        let left = zip.with(
            |_| true,
            &[
                (".DS_Store", b"finder"),
                ("Notes-upriv/desktop.ini", b"explorer"),
                ("Notes-upriv/notes/to do.txt", b"a note"),
                (
                    "Notes-upriv/notes/store/header/vault.header.old.1.a",
                    b"aside",
                ),
                ("Notes-upriv/notes/packed.bin", b"packed by another app"),
            ],
        );
        let left = left.pack_unsupported("packed.bin");
        assert_eq!(copy(&root, &left).unwrap(), whole("copy"));
        let store = |id: &str| {
            crate::test_support::dir_bytes(&root.vault_store_dir(id).unwrap())
                .into_keys()
                .collect::<Vec<_>>()
        };
        assert_eq!(store("copy"), store("notes"));
    }

    /// The path in `store/data/` of the blob of `path` in the vault `notes`.
    fn blob_of(root: &DataFolder, path: &str) -> String {
        let store = crate::store::open_store(root.vault_store_dir("notes").unwrap(), PW).unwrap();
        let node = store.index.find(path).expect(path);
        let (id, _, _) = node.as_file().expect(path);
        format!("{}/{id}.blob", &id[..2])
    }

    /// A part that does not come in whole costs the file it holds and no
    /// other: the copy counts it, and the check after the first unlock marks
    /// that file.
    #[test]
    fn a_damaged_part_costs_the_file_it_holds() {
        let (_tmp, root) = data_folder_with(&[]);
        let damaged = ["cut.txt", "empty.txt", "flipped.txt", "gone.txt"];
        let bodies = damaged.map(|path| (path, path.as_bytes()));
        notes_with(
            &root,
            &[&bodies[..], &[("whole.txt", b"it reads")]].concat(),
        );
        let [cut, empty, flipped, gone] = damaged.map(|path| blob_of(&root, path));
        // Past the key copy and the nonce, in the one chunk of each.
        let in_chunk = KEY_COPY_LEN as usize + 30;
        let zip = exported(&root, StoreExportInclude::default())
            .cut(&cut, in_chunk as u32)
            .cut(&empty, 0)
            .damage(&flipped, in_chunk)
            .damage_header(&gone);
        let copied = copy(&root, &zip).unwrap();
        assert_eq!((copied.parts_damaged, copied.backups_left_out), (4, 0));

        let vault = root.vault_dir("copy").unwrap();
        let changed = |vault: &Path| {
            let saved = load_vault_persistence(vault).unwrap().unwrap();
            saved.changed_blobs.len()
        };
        // The one that is not there needs no check: the unlock misses it.
        assert_eq!(changed(&vault), 3);
        open_vault(&root, "copy", PW).unwrap();
        update_blobs(&root, "copy", &test_job_id()).unwrap();
        let marked = fs_problems(&root, "copy").unwrap().files;
        let marked: Vec<String> = marked.into_iter().map(|file| file.path).collect();
        assert_eq!(marked, damaged.map(|path| format!("/{path}")));
        assert_eq!(changed(&vault), 0);
        close_vault(&root, "copy").unwrap();
        for (path, body) in vault_files(&root, "copy", PW) {
            assert_eq!(body.is_some(), path == "whole.txt", "{path}");
        }

        // Its export keeps the rest.
        let out = tempfile::tempdir().unwrap();
        let export = crate::vault::export_plain_zip(
            &root,
            "copy",
            PW,
            Default::default(),
            out.path(),
            &test_job_id(),
        )
        .unwrap();
        assert_eq!(export.unreadable, damaged);
    }

    /// A header or an index that did not survive is what Rebuild is for, as in
    /// a vault that lost it on the disk.
    #[test]
    fn a_vault_with_no_header_or_index_that_reads_comes_in_and_rebuilds() {
        let (_tmp, root) = data_folder_with(&[]);
        notes_with(&root, &[("a.txt", b"alpha")]);
        let zip = exported(&root, StoreExportInclude::default());
        let without = |folder: &str| {
            let folder = format!("/{folder}/");
            zip.with(|name| !name.contains(&folder), &[])
        };
        let all_damaged = [
            HEADER_FILE_NAME,
            HEADER_COPY_FILE_NAME,
            INDEX_FILE_NAME,
            INDEX_COPY_FILE_NAME,
        ]
        .into_iter()
        .fold(zip.clone(), |zip, file| zip.damage(&format!("/{file}"), 0));
        for (id, zip, unlock) in [
            ("no-header", without(HEADER_DIR_NAME), "header"),
            ("no-index", without(INDEX_DIR_NAME), "index"),
            ("all-damaged", all_damaged, "header"),
        ] {
            let settings = quiet_settings(id, id);
            let copied = import_store_zip(&root, settings, &zip.0, false, &test_job_id()).unwrap();
            // They are no part of a file.
            assert_eq!(copied, whole(id));
            let refused = open_vault(&root, id, PW).map(|_| ());
            match unlock {
                "header" => assert!(
                    matches!(refused, Err(UprivError::VaultHeaderUnreadable)),
                    "{id}: {refused:?}"
                ),
                _ => assert!(
                    matches!(refused, Err(UprivError::VaultIndexUnreadable { .. })),
                    "{id}: {refused:?}"
                ),
            }
            rebuild_vault(&root, id, PW, &test_job_id()).unwrap();
            assert_eq!(
                vault_files(&root, id, PW)["a.txt"].as_deref(),
                Some(&b"alpha"[..]),
                "{id}"
            );
        }
    }

    #[test]
    fn a_vault_nothing_names_is_refused_and_leaves_no_folder() {
        let (_tmp, root) = data_folder_with(&[]);
        notes_with(&root, &[]);
        // Its header is damaged, and it has no blob with a copy of it.
        let zip = exported(&root, StoreExportInclude::default())
            .with(|name| !name.contains("/data/"), &[])
            .damage(&format!("/{HEADER_FILE_NAME}"), 0)
            .damage(&format!("/{HEADER_COPY_FILE_NAME}"), 0);
        let documents = ZipBytes::holding(&[("Notes/a.txt", b"alpha")]);
        for zip in [zip, documents, ZipBytes(b"not a zip".to_vec())] {
            let refused = copy(&root, &zip);
            assert!(
                matches!(refused, Err(UprivError::ImportArchiveInvalid { .. })),
                "{refused:?}"
            );
            assert!(nothing_left(&root));
        }
    }

    #[test]
    fn a_source_that_is_no_file_is_not_found() {
        let (tmp, root) = data_folder_with(&[]);
        let missing = tmp.path().join("no-such.zip");
        for source in ["Notes.zip", missing.to_str().unwrap()] {
            let settings = quiet_settings("copy", "Copy");
            let refused = import_store(&root, settings, source, None, false, &test_job_id());
            assert!(
                matches!(refused, Err(UprivError::ImportArchiveNotFound(_))),
                "{refused:?}"
            );
        }
    }

    /// The room for the vault's files is checked before its folder exists, and
    /// one the drive cannot hold as one file names what was chosen.
    #[test]
    fn a_vault_the_drive_cannot_hold_makes_no_folder() {
        let (tmp, root) = data_folder_with(&[]);
        notes_with(&root, &[("a.txt", &[7u8; 100_000])]);
        let zip = exported(&root, StoreExportInclude::default());
        let store = crate::test_support::dir_bytes(&root.vault_store_dir("notes").unwrap());
        let notice = PathBuf::from(crate::store::STORE_DANGER_FILE_NAME);
        let sizes = || {
            let own = store.iter().filter(|(path, _)| **path != notice);
            own.map(|(_, body)| body.len() as u64)
        };
        let needed: u64 = sizes().sum();
        let short = with_free_bytes(needed - 1, || copy(&root, &zip));
        assert!(
            matches!(short, Err(UprivError::ImportSpaceShort { needed: asked, .. }) if asked == needed),
            "{short:?}"
        );
        assert!(nothing_left(&root));

        let path = tmp.path().join("My notes.zip");
        crate::host_fs::write(&path, &zip.0).unwrap();
        let folder = unzipped(&zip);
        let limit = sizes().max().unwrap() - 1;
        for (chosen, name) in [
            (path, "My notes.zip"),
            (folder.path().join("Notes-upriv"), "Notes-upriv"),
        ] {
            let blocked = with_file_limit(limit, || copy_folder(&root, "copy", &chosen));
            assert!(
                matches!(&blocked, Err(UprivError::ImportBlocked { count: 1, items, whole: true })
                    if items[0].path == name && items[0].reason == ImportBlockReason::TooLarge),
                "{blocked:?}"
            );
            assert!(nothing_left(&root));
        }
        with_free_bytes(needed, || with_file_limit(limit + 1, || copy(&root, &zip))).unwrap();
    }

    /// Make the vault `copy`, with its backups, from the `.zip` that `reader`
    /// reads.
    fn copy_watched(
        root: &DataFolder,
        reader: impl Read + Seek,
        len: u64,
        id: &str,
    ) -> Result<ImportedStore> {
        let settings = quiet_settings("copy", "Copy");
        Job::run(id, JobKind::VaultImport, Some("copy"), |job| {
            copy_from_zip(root, settings, reader, len, "Notes.zip", true, job)
        })
    }

    /// A stop while the vault is copied, and one once the backups it brings
    /// wait beside the data folder's, take everything back.
    #[test]
    fn a_stopped_copy_leaves_no_vault_no_backup_and_no_record() {
        let (_tmp, root) = data_folder_with(&[]);
        notes_with(&root, &[("a.txt", b"alpha")]);
        backed_up(&root);
        let zip = exported(
            &root,
            StoreExportInclude {
                backups: crate::BackupScope::InUse,
            },
        );
        let len = zip.0.len() as u64;
        let blob = zip.data(&blob_of(&root, "a.txt")) as u64;
        // The last byte of the one backup it carries.
        let mut archive = ZipArchive::new(Cursor::new(&zip.0)).unwrap();
        let backup = archive
            .file_names()
            .find(|name| name.contains("/upriv-backups/") && name.ends_with(".zip"))
            .unwrap()
            .to_string();
        let backup = archive.by_name(&backup).unwrap();
        let last = backup.data_start() + backup.size() - 1;
        for at in [blob, last] {
            let id = test_job_id();
            let stopping = WatchedSource::new(&zip, at..at + 1, || {
                crate::session::stop_job(&id).unwrap();
                Ok(())
            });
            let stopped = copy_watched(&root, stopping, len, &id);
            assert!(
                matches!(stopped, Err(UprivError::JobStopped)),
                "{stopped:?}"
            );
            assert!(nothing_left(&root), "stopped at {at} of {len}");
        }
        let copied = copy_watched(&root, Cursor::new(&zip.0), len, &test_job_id());
        assert_eq!(copied.unwrap(), whole("copy"));
    }

    /// A drive that takes the new vault's path while it is copied, with a
    /// vault of its own under the same id: that vault stays as it is.
    #[cfg(unix)]
    #[test]
    fn a_vault_that_takes_the_place_of_the_copy_is_left_alone() {
        use crate::test_support::{copy_dir, dir_bytes};
        let (_other, other) = data_folder_with(&[]);
        create_vault(&other, quiet_settings("copy", "Theirs"), PW, FAST_KDF).unwrap();
        let theirs = other.vault_dir("copy").unwrap();

        let (tmp, root) = data_folder_with(&[]);
        notes_with(&root, &[("a.txt", b"alpha")]);
        let zip = exported(&root, StoreExportInclude::default());
        let blob = zip.data(&blob_of(&root, "a.txt")) as u64;
        let dest = root.vault_dir("copy").unwrap();
        let swapped = WatchedSource::new(&zip, blob..blob + 1, || {
            std::fs::rename(&dest, tmp.path().join("aside"))?;
            copy_dir(&theirs, &dest);
            Ok(())
        });
        let copied = copy_watched(&root, swapped, zip.0.len() as u64, &test_job_id());
        assert!(
            matches!(copied, Err(UprivError::VaultDriveLost)),
            "{copied:?}"
        );
        assert_eq!(dir_bytes(&dest), dir_bytes(&theirs));
    }

    #[test]
    fn a_failure_of_the_chosen_file_ends_the_copy() {
        let (_tmp, root) = data_folder_with(&[]);
        notes_with(&root, &[("a.txt", b"alpha")]);
        let zip = exported(&root, StoreExportInclude::default());
        let blob = zip.data(&blob_of(&root, "a.txt")) as u64;
        let failing = WatchedSource::new(&zip, blob..blob + 1, || {
            Err(std::io::Error::other("the drive is gone"))
        });
        let failed = copy_watched(&root, failing, zip.0.len() as u64, &test_job_id());
        assert!(matches!(failed, Err(UprivError::Io(_))), "{failed:?}");
        assert!(nothing_left(&root));
    }

    const PLAIN_WHOLE: VaultStorage = VaultStorage {
        mode: VaultStorageMode::PlainText,
        plain_files: VaultPlainFiles::Whole,
    };

    /// The storage value of the vault `id`: the one sealed in its index, and
    /// the copy in its settings.
    fn storage_of(root: &DataFolder, id: &str) -> (VaultStorage, VaultStorage) {
        let store = crate::store::open_store(root.vault_store_dir(id).unwrap(), PW).unwrap();
        let settings = load_vault_settings(root.vault_dir(id).unwrap()).unwrap();
        (store.index.storage, settings.storage)
    }

    /// The copy keeps the storage value sealed in the vault, whatever the
    /// wizard says, with the copy of it that came along. Settings that are
    /// missing, damaged, or too large to be real carry the default, and what
    /// else is in the `.zip` never hides them.
    #[test]
    fn a_copy_keeps_its_sealed_storage_and_takes_the_copy_it_carries() {
        let (_tmp, root) = data_folder_with(&[]);
        let mut settings = quiet_settings("notes", "Notes");
        settings.storage = PLAIN_WHOLE;
        create_vault(&root, settings, PW, FAST_KDF).unwrap();
        let zip = exported(&root, StoreExportInclude::default());
        let import = |id: &str, zip: &ZipBytes| {
            let settings = quiet_settings(id, id);
            assert_eq!(settings.storage, VaultStorage::default());
            import_store_zip(&root, settings, &zip.0, false, &test_job_id()).unwrap();
            storage_of(&root, id)
        };
        let carried = (PLAIN_WHOLE, PLAIN_WHOLE);
        assert_eq!(import("copy", &zip), carried);
        let backup = backed_up(&root);
        let settings = quiet_settings("restored", "Restored");
        import_store(&root, settings, &backup, None, false, &test_job_id()).unwrap();
        assert_eq!(storage_of(&root, "restored"), carried);
        let first = ZipBytes::holding(&[("Notes-upriv/notes/packed.bin", b"x")]);
        let mut archive = ZipArchive::new(Cursor::new(&zip.0)).unwrap();
        let entries: Vec<(String, Vec<u8>)> = (0..archive.len())
            .map(|index| {
                let mut entry = archive.by_index(index).unwrap();
                let mut body = Vec::new();
                entry.read_to_end(&mut body).unwrap();
                (entry.name().to_string(), body)
            })
            .filter(|(name, _)| !name.ends_with('/'))
            .collect();
        let entries: Vec<(&str, &[u8])> = entries
            .iter()
            .map(|(name, body)| (name.as_str(), body.as_slice()))
            .collect();
        let behind = first.with(|_| true, &entries).damage_header("packed.bin");
        assert_eq!(import("behind", &behind), carried);

        let default = (PLAIN_WHOLE, VaultStorage::default());
        let missing = zip.with(|name| !name.ends_with("/vault_settings.toml"), &[]);
        assert_eq!(import("missing", &missing), default);
        let damaged = zip.clone().replace("/vault_settings.toml", b"not toml");
        assert_eq!(import("damaged", &damaged), default);
        let mut settings = toml::to_string(&{
            let mut settings = quiet_settings("notes", "Notes");
            settings.storage = PLAIN_WHOLE;
            settings
        })
        .unwrap()
        .into_bytes();
        settings.resize(SETTINGS_MAX_BYTES as usize, b'\n');
        let largest = zip.clone().replace("/vault_settings.toml", &settings);
        assert_eq!(import("largest", &largest), carried);
        settings.push(b'\n');
        let too_large = zip.replace("/vault_settings.toml", &settings);
        assert_eq!(import("too-large", &too_large), default);
    }

    /// A vault a newer Upriv wrote is refused before any folder is made.
    /// Settings a newer Upriv wrote are not used, and the copy is made with
    /// the wizard's.
    #[test]
    fn a_vault_a_newer_upriv_wrote_makes_nothing_and_newer_settings_are_not_used() {
        let (_tmp, root) = data_folder_with(&[]);
        notes_with(&root, &[]);
        let zip = exported(&root, StoreExportInclude::default());
        let header = crate::store::VaultHeader::path(root.vault_store_dir("notes").unwrap());
        let mut header: serde_json::Value =
            serde_json::from_slice(&crate::host_fs::read(header).unwrap()).unwrap();
        header["format_version"] = serde_json::json!(2);
        let header = serde_json::to_vec(&header).unwrap();
        for file in [HEADER_FILE_NAME, HEADER_COPY_FILE_NAME] {
            let file = format!("/{file}");
            let newer = zip.clone().replace(&file, &header);
            // One whose checksum fails is seen once it is copied.
            for newer in [newer.clone(), newer.damage_checksum(&file)] {
                let refused = copy(&root, &newer);
                assert!(
                    matches!(
                        refused,
                        Err(UprivError::FileTooNew {
                            file: crate::settings::tolerant::FileKind::Header,
                            format_version: 2,
                        })
                    ),
                    "{refused:?}"
                );
                assert!(nothing_left(&root));
            }
        }

        let settings = b"format_version = 2\n[vault]\nid = \"notes\"\ndisplay_name = \"Notes\"\n";
        let newer_settings = zip.replace("/vault_settings.toml", settings);
        assert_eq!(copy(&root, &newer_settings).unwrap(), whole("copy"));
        let settings = load_vault_settings(root.vault_dir("copy").unwrap()).unwrap();
        assert_eq!(settings.vault.display_name, "Copy");
        assert!(vault_files(&root, "copy", PW).is_empty());
    }

    /// `zip`, unzipped in a folder of its own.
    fn unzipped(zip: &ZipBytes) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let mut archive = ZipArchive::new(Cursor::new(&zip.0)).unwrap();
        archive.extract(dir.path()).unwrap();
        dir
    }

    /// Make the vault `id`, with its backups, from the folder `chosen`.
    fn copy_folder(root: &DataFolder, id: &str, chosen: &Path) -> Result<ImportedStore> {
        let settings = quiet_settings(id, id);
        let source = chosen.to_str().unwrap();
        import_store(root, settings, source, None, true, &test_job_id())
    }

    /// An unzipped export, and the folder a system adds around it, bring the
    /// vault with its password and the backups beside it. Nothing above what
    /// was chosen is read, and it stays as it was.
    #[test]
    fn a_vault_comes_in_from_each_folder_around_it() {
        let (_tmp, root) = data_folder_with(&[]);
        notes_with(&root, &[("a.txt", b"alpha")]);
        backed_up(&root);
        let include = StoreExportInclude {
            backups: crate::BackupScope::InUse,
        };
        let export = unzipped(&exported(&root, include));
        let vault = export.path().join("Notes-upriv/notes");
        let before = crate::test_support::dir_bytes(export.path());
        let store = |id: &str| crate::test_support::dir_bytes(&root.vault_store_dir(id).unwrap());
        for (id, chosen, name, backups) in [
            ("outer", export.path(), Some("Notes"), 1),
            ("export", vault.parent().unwrap(), Some("Notes"), 1),
            ("vault", &vault, Some("Notes"), 0),
            ("store", &vault.join(STORE_DIR_NAME), None, 0),
        ] {
            let item = ChosenItem {
                path: chosen,
                name: None,
            };
            let probed = probe_import_folder(item, &test_job_id()).unwrap();
            assert_eq!(probed.kind, ImportProbeKind::Store, "{id}");
            assert_eq!(probed.vault_name.as_deref(), name, "{id}");
            assert_eq!((probed.backups, probed.other_items), (backups, 0), "{id}");
            let effort = probed.settings.read().map(|settings| settings.kdf);
            assert_eq!(effort, name.map(|_| Some(FAST_KDF)), "{id}");

            assert_eq!(copy_folder(&root, id, chosen).unwrap(), whole(id));
            assert_eq!(store(id), store("notes"), "{id}");
            assert_eq!(list_backups(&root, id).unwrap().len(), backups, "{id}");
            let files = vault_files(&root, id, PW);
            assert_eq!(files["a.txt"].as_deref(), Some(&b"alpha"[..]), "{id}");
        }
        assert_eq!(crate::test_support::dir_bytes(export.path()), before);
    }

    /// A vault's folder on the disk holds what no copy of it takes: a header
    /// that was replaced may still open with an earlier password.
    #[test]
    fn a_vaults_own_folder_brings_only_what_a_copy_takes() {
        let (_other, other) = data_folder_with(&[]);
        notes_with(&other, &[("a.txt", b"alpha")]);
        let vault = other.vault_dir("notes").unwrap();
        let expected = crate::test_support::dir_bytes(&vault.join(STORE_DIR_NAME));
        for left in [
            "unclaimed/ab00.blob",
            "erasing/ab01.blob",
            "store/photo.jpg",
            "store/header/vault.header.old.41.7",
            "store/index/root.idx.enc.tmp.41.7",
            "store/photos/a.jpg",
        ] {
            let left = vault.join(left);
            std::fs::create_dir_all(left.parent().unwrap()).unwrap();
            std::fs::write(left, b"stays").unwrap();
        }
        let (_tmp, root) = data_folder_with(&[]);
        assert_eq!(copy_folder(&root, "copy", &vault).unwrap(), whole("copy"));
        let copied = root.vault_dir("copy").unwrap();
        let store = crate::test_support::dir_bytes(&copied.join(STORE_DIR_NAME));
        assert_eq!(store, expected);
        assert!(!copied.join("unclaimed").exists() && !copied.join("erasing").exists());
    }

    /// A vault of the data folder in use is copied only while it is closed,
    /// and held until the copy ends. Its mark holds it, not its folder's lock:
    /// a rename waits for that one with the registry's, which the copy takes.
    #[test]
    fn a_vault_of_this_data_folder_is_held_while_it_is_copied() {
        use std::cell::Cell;
        use std::rc::Rc;

        let (_tmp, root) = data_folder_with(&[]);
        notes_with(&root, &[("a.txt", b"alpha")]);
        let vault = root.vault_dir("notes").unwrap();
        open_vault(&root, "notes", PW).unwrap();
        for chosen in [&vault, &vault.join(STORE_DIR_NAME)] {
            let refused = copy_folder(&root, "copy", chosen);
            assert!(
                matches!(refused, Err(UprivError::VaultMustBeClosed)),
                "{refused:?}"
            );
            assert!(nothing_left(&root));
        }
        close_vault(&root, "notes").unwrap();

        // A delete, asked while the copy writes its new vault.
        let held = Rc::new(Cell::new((false, false)));
        let (seen, during, folder) = (Rc::clone(&held), root.clone(), vault.clone());
        crate::paths::observe_atomic_writes(Some(Box::new(move || {
            let delete = delete_vault(&during, "notes", Default::default(), false, &test_job_id());
            let refused = matches!(delete, Err(UprivError::VaultSettingsBusy { .. }));
            let lock_is_free = crate::session::try_with_vault_dir_lock(&folder, || Ok(())).is_ok();
            seen.set((refused, lock_is_free));
        })));
        let copied = copy_folder(&root, "copy", &vault);
        crate::paths::observe_atomic_writes(None);
        assert_eq!(copied.unwrap(), whole("copy"));
        assert_eq!(held.get(), (true, true), "(delete refused, lock free)");
        for id in ["notes", "copy"] {
            let files = vault_files(&root, id, PW);
            assert_eq!(files["a.txt"].as_deref(), Some(&b"alpha"[..]), "{id}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_vault_of_this_data_folder_is_known_whichever_way_leads_to_it() {
        let (tmp, root) = data_folder_with(&[]);
        let (_other, other) = data_folder_with(&[]);
        for root in [&root, &other] {
            notes_with(root, &[]);
        }
        let link = tmp.path().join("link");
        std::os::unix::fs::symlink(root.vaults_dir(), &link).unwrap();
        let id_at = |vaults: &Path| own_vault_at(&root, &vaults.join("notes/store")).unwrap();
        for own in [&root.vaults_dir(), &link] {
            assert_eq!(id_at(own).as_deref(), Some("notes"), "{own:?}");
        }
        assert_eq!(id_at(&other.vaults_dir()), None);
    }

    /// A part that cannot be read costs its file, as one damaged in a `.zip`
    /// does, and so does a whole shard folder.
    #[cfg(unix)]
    #[test]
    fn a_part_of_a_folder_that_cannot_be_read_costs_the_file_it_holds() {
        use std::os::unix::fs::PermissionsExt;

        if crate::test_support::running_as_root() {
            return;
        }
        let (_other, other) = data_folder_with(&[]);
        notes_with(
            &other,
            &[("a.txt", b"alpha"), ("b.txt", b"beta"), ("c.txt", b"it")],
        );
        let vault = other.vault_dir("notes").unwrap();
        let data = vault.join(STORE_DIR_NAME).join(crate::store::DATA_DIR_NAME);
        let (blob, shard) = (blob_of(&other, "a.txt"), blob_of(&other, "b.txt"));
        let locked = [data.join(blob), data.join(&shard[..2])];
        let mode = |mode: u32| {
            for path in &locked {
                std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
            }
        };
        let (_tmp, root) = data_folder_with(&[]);
        mode(0o000);
        let copied = copy_folder(&root, "copy", &vault);
        mode(0o700);
        let copied = copied.unwrap();
        assert_eq!((copied.parts_damaged, copied.backups_left_out), (2, 0));
        let read: Vec<bool> = vault_files(&root, "copy", PW)
            .into_values()
            .map(|body| body.is_some())
            .collect();
        assert_eq!(read, [false, false, true]);
    }

    /// The folder is taken away, or the person stops, once the new vault is
    /// begun: nothing is left of it.
    #[test]
    fn a_folder_that_stops_answering_and_a_stop_leave_no_vault() {
        let (_other, other) = data_folder_with(&[]);
        notes_with(&other, &[("a.txt", b"alpha")]);
        let chosen = other.vault_dir("notes").unwrap();
        let (_tmp, root) = data_folder_with(&[]);
        let copied_while = |id: &str, during: Box<dyn FnMut()>| {
            crate::paths::observe_atomic_writes(Some(during));
            let settings = quiet_settings("copy", "Copy");
            let copied = import_store(&root, settings, chosen.to_str().unwrap(), None, true, id);
            crate::paths::observe_atomic_writes(None);
            assert!(nothing_left(&root), "{copied:?}");
            copied
        };
        let id = test_job_id();
        let stopping = id.clone();
        let stopped = copied_while(
            &id,
            Box::new(move || {
                let _ = crate::session::stop_job(&stopping);
            }),
        );
        assert!(
            matches!(stopped, Err(UprivError::JobStopped)),
            "{stopped:?}"
        );
        let (from, aside) = (chosen.clone(), other.root().join("aside"));
        let gone = copied_while(
            &test_job_id(),
            Box::new(move || {
                let _ = std::fs::rename(&from, &aside);
            }),
        );
        assert!(
            matches!(gone, Err(UprivError::ImportSourceGone)),
            "{gone:?}"
        );
    }

    #[test]
    fn a_folder_that_holds_no_vault_makes_none() {
        let (tmp, root) = data_folder_with(&[]);
        let documents = tmp.path().join("documents");
        std::fs::create_dir(&documents).unwrap();
        let refused = copy_folder(&root, "copy", &documents);
        assert!(
            matches!(refused, Err(UprivError::ImportArchiveInvalid { .. })),
            "{refused:?}"
        );
        assert!(nothing_left(&root));
    }
}
