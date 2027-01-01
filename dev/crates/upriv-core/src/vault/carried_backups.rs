//! A store export carries backup zips unchanged in a single upriv-backups/
//! directory beside the vault. Imports validate their vault identity and
//! pin them, outside automatic rotation.

use std::collections::BTreeSet;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use crate::error::{Result, UprivError};
use crate::folder_list::backup_dirs::zips_dir;
use crate::host_fs::HostFsQuery;
use crate::paths::DataFolder;
use crate::renames::{refused, rename_durable, RenameError, Renames};
use crate::session::Job;

use super::archive_import::SizedEntry;
use super::backup::holds_backup_of;
use super::unfinished::creating_marker_path;
use super::vault_source::{SourceFile, VaultFiles, VaultSource};
use super::zip_io::{copy_through, PacedFile, ZIP_COPY_BUFFER};

pub(crate) use crate::folder_list::BACKUPS_FOLDER_NAME as CARRIED_BACKUPS_DIR;

/// A flat, portable file name and the file to copy.
#[derive(Debug, Clone)]
pub(crate) struct CarriedBackup {
    pub(crate) member: String,
    pub(crate) path: PathBuf,
}

impl CarriedBackup {
    pub(crate) fn package_path(&self) -> String {
        format!("{CARRIED_BACKUPS_DIR}/{}", self.member)
    }
}

/// The bytes of `carried` together.
pub(super) fn carried_bytes(carried: &[CarriedBackup]) -> Result<u64> {
    let mut bytes = 0u64;
    for backup in carried {
        bytes = bytes.saturating_add(crate::host_fs::metadata(&backup.path)?.len());
    }
    Ok(bytes)
}

/// Resolve collisions across all folders and tiers, including case variants.
pub(crate) struct CarriedNames {
    used: BTreeSet<String>,
}

impl CarriedNames {
    pub(crate) fn new() -> Self {
        Self {
            used: BTreeSet::new(),
        }
    }

    pub(crate) fn member(&mut self, file: &str) -> String {
        let stem = file.strip_suffix(".zip").unwrap_or(file);
        let mut name = file.to_string();
        let mut number = 2u32;
        while !self.used.insert(name.to_lowercase()) {
            name = numbered_name(stem, number);
            number += 1;
        }
        name
    }
}

fn numbered_name(stem: &str, number: u32) -> String {
    let suffix = format!("_{number}.zip");
    let end = stem.floor_char_boundary(255 - suffix.len());
    format!("{}{suffix}", &stem[..end])
}

/// Resolve names before saving external folder references. Reserve the
/// other staged names too, so a rename never displaces another import.
pub(super) fn prepare_external_saves(staging: &Path, target: &Path) -> Result<Vec<String>> {
    let saves = zips_dir(target, true);
    let mut names = CarriedNames::new();
    if real_directory(&saves)? {
        for entry in crate::host_fs::read_dir(&saves)? {
            names
                .used
                .insert(entry?.file_name().to_string_lossy().to_lowercase());
        }
    }
    let dir = zips_dir(staging, true);
    let mut files = Vec::new();
    let mut conflicts = Vec::new();
    for entry in crate::host_fs::read_dir(&dir)? {
        let file = entry?
            .file_name()
            .into_string()
            .map_err(|_| UprivError::BackupNameTooLong)?;
        if names.used.insert(file.to_lowercase()) {
            files.push(file);
        } else {
            conflicts.push(file);
        }
    }
    let mut renames = Renames::default();
    for file in conflicts {
        let free = names.member(&file);
        renames
            .rename(&dir.join(file), &dir.join(&free))
            .map_err(refused)?;
        files.push(free);
    }
    renames.flush()?;
    Ok(files)
}

/// Where an import stages the backups it brings for the vault `vault_id`
/// before the vault is whole: `upriv-backups/.<id>.importing/`, a name no
/// vault's folder takes, so a cut-off import never reads as a vault that
/// has backups.
pub(crate) fn staging_dir(root: &DataFolder, vault_id: &str) -> Result<PathBuf> {
    let id = crate::paths::vault_id_component(vault_id)?;
    Ok(root.backups_folder().join(format!(".{id}.importing")))
}

/// Never follow a link in a backup directory. Only absence is optional.
fn real_directory(path: &Path) -> Result<bool> {
    match crate::host_fs::entry_kind(path) {
        Ok(crate::host_fs::EntryKind::Dir) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.into()),
        Ok(_) => Err(UprivError::VaultStoreInvalid {
            path: path.to_path_buf(),
            detail: "expected a real backup directory".into(),
        }),
    }
}

fn ensure_directory(path: &Path) -> Result<()> {
    if !real_directory(path)? {
        crate::host_fs::create_dir_private(path)?;
    }
    Ok(())
}

/// Only the operation that created this directory can claim it. An
/// unreadable marker is a reason to retry, never permission to delete.
fn owned(dir: &Path, token: &str) -> Result<bool> {
    if !real_directory(dir)? {
        return Ok(false);
    }
    let marker = creating_marker_path(dir);
    match crate::host_fs::entry_kind(&marker) {
        Ok(crate::host_fs::EntryKind::File) => {
            let file = crate::paths::open_nofollow(&marker, crate::paths::NofollowMode::Read)?;
            let mut bytes = Vec::new();
            file.take(token.len() as u64 + 1).read_to_end(&mut bytes)?;
            Ok(bytes == token.as_bytes())
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Ok(_) => Ok(false),
        Err(error) => Err(error.into()),
    }
}

pub(super) fn remove_staged(staging: &Path, token: &str) -> Result<()> {
    if real_directory(staging.parent().expect("backups folder"))? && owned(staging, token)? {
        crate::host_fs::remove_dir_all(staging)?;
    }
    Ok(())
}

pub(super) fn clear_published_marker(target: &Path, token: &str) -> Result<()> {
    if owned(target, token)? {
        crate::host_fs::remove_file(creating_marker_path(target))?;
    }
    Ok(())
}

pub(super) fn publish_staged(staging: &Path, target: &Path, token: &str) -> Result<()> {
    super::backup::check_backup_dirs(target)?;
    if !real_directory(staging.parent().expect("backups folder"))? || !owned(staging, token)? {
        return Err(UprivError::VaultStoreInvalid {
            path: staging.to_owned(),
            detail: "missing import backup marker".into(),
        });
    }
    place_staged_backups(staging, target)
}

/// An interrupted store import records the backups it puts outside the data
/// folder before publishing them.
/// Check their final names and vault identity without writing to the drive.
pub(super) fn external_backups_confirmed(root: &DataFolder, id: &str, vault: &Path) -> bool {
    let Ok(Some(record)) = super::persistence::load_vault_persistence_readonly(vault) else {
        return false;
    };
    let Some(first) = record.backups_written.first() else {
        return record.backup_folders.is_empty();
    };
    // All backups of one import share a destination. Never probe another
    // location just because a persistence record names it.
    let recorded = record
        .folder(&first.folder)
        .and_then(|folder| folder.candidate());
    let Some(target) = super::backup_folder::targets(root, id, vault)
        .into_iter()
        .filter(|target| !target.is_default())
        .find(|target| recorded.as_ref() == Some(&target.dir))
    else {
        return false;
    };
    if super::backup::check_backup_dirs(&target.dir).is_err() {
        return false;
    }
    let store = vault.join(crate::paths::STORE_DIR_NAME);
    let saves = zips_dir(&target.dir, true);
    record.backups_written.iter().all(|zip| {
        let path = saves.join(&zip.name);
        zip.folder == first.folder
            && crate::host_fs::symlink_metadata(&path).is_ok_and(|meta| meta.is_file())
            && holds_backup_of(&path, &store)
    })
}

/// Called only for a matching vault marker and device record.
pub(super) fn recover_staged(root: &DataFolder, id: &str, token: &str) -> Result<()> {
    let dir = root.vault_dir(id)?;
    if dir.join("vault_settings.toml").host_is_file() {
        let targets = super::backup_folder::targets(root, id, &dir);
        for target in targets.iter().filter(|target| !target.is_default()) {
            // An import stages nothing behind a link.
            if super::backup::check_backup_dirs(&target.dir).is_err() {
                continue;
            }
            let staging = target.dir.join(format!(".{id}.importing"));
            if real_directory(&target.dir)? && owned(&staging, token)? {
                if let Some(record) = super::persistence::load_vault_persistence_readonly(&dir)? {
                    if record
                        .backup_folders
                        .iter()
                        .any(|folder| folder.candidate().as_ref() == Some(&target.dir))
                    {
                        return publish_staged(&staging, &target.dir, token);
                    }
                    return Err(UprivError::BackupUnavailable(
                        crate::folder_probe::FolderState::Refused,
                    ));
                }
                return remove_staged(&staging, token);
            }
        }
    }
    let staging = staging_dir(root, id)?;
    if !real_directory(&root.backups_folder())? {
        return Ok(());
    }
    let target = root.backups_dir(id)?;
    if !owned(&staging, token)? {
        return clear_published_marker(&target, token);
    }
    let persistence = super::persistence::persistence_path(&dir);
    match crate::host_fs::entry_kind(&persistence) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            remove_staged(&staging, token)
        }
        Err(error) => Err(error.into()),
        Ok(crate::host_fs::EntryKind::File)
            if super::persistence::load_vault_persistence_readonly(&dir)?.is_some() =>
        {
            publish_staged(&staging, &target, token)?;
            clear_published_marker(&target, token)
        }
        Ok(_) => Err(UprivError::VaultStoreInvalid {
            path: persistence,
            detail: "cannot confirm import completion".into(),
        }),
    }
}

/// Copy the backups in `files`, which the vault `source` reads carries, into
/// `staging` (`saves/`), as the next part of `job`. One that does not copy
/// whole, or holds no backup of the vault whose store is `store`, is removed
/// and left out: by now that vault is whole, and no backup costs it. Only a
/// stop ends the copy. Returns how many stayed.
pub(super) fn stage_carried_backups<S: VaultSource>(
    source: &mut S,
    files: &VaultFiles<S::Place>,
    store: &Path,
    staging: &Path,
    token: &str,
    job: &Job,
) -> Result<usize> {
    if make_staging(staging, token).is_err() {
        return Ok(0);
    }
    let saves = zips_dir(staging, true);
    let mut left = files.backups_max;
    let mut staged = 0usize;
    for backup in &files.backups {
        job.ensure_running()?;
        let Some(rest) = left.checked_sub(backup.size) else {
            continue;
        };
        // One that is left out cost its writes too.
        left = rest;
        let fits = crate::folder_probe::room_for(&saves, backup.size).is_ok();
        let path = saves.join(&backup.name);
        if fits && copy_backup(source, backup, &path, store).unwrap_or(false) {
            staged += 1;
        }
    }
    // A stop fails the read it cuts short.
    job.ensure_running()?;
    if staged == 0 {
        let _ = remove_staged(staging, token);
    }
    Ok(staged)
}

/// Make `staging` and its `saves/`, with the marker that says which import
/// owns it. What a failure made goes.
fn make_staging(staging: &Path, token: &str) -> Result<()> {
    ensure_directory(staging.parent().expect("backups folder"))?;
    crate::host_fs::create_dir_private(staging)?;
    let marker = creating_marker_path(staging);
    let made = (|| -> Result<()> {
        let mut file = crate::paths::open_nofollow(&marker, crate::paths::NofollowMode::CreateNew)?;
        file.write_all(token.as_bytes())?;
        file.sync_all()?;
        crate::host_fs::create_dir_private(zips_dir(staging, true))?;
        Ok(())
    })();
    if made.is_err() {
        let _ = crate::host_fs::remove_file(&marker);
        let _ = crate::host_fs::remove_dir(staging);
    }
    made
}

/// Copy `backup` to `path`, a new file, whole and on the disk. Whether it
/// holds a backup of the vault whose store is `store`; the file goes when it
/// does not, or when its copy fails.
fn copy_backup<S: VaultSource>(
    source: &mut S,
    backup: &SourceFile<S::Place>,
    path: &Path,
    store: &Path,
) -> std::io::Result<bool> {
    let mut reader = SizedEntry::new(source.open(backup)?, backup.size);
    let created = crate::host_fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)?;
    let mut out = PacedFile::new(created);
    let mut buf = vec![0u8; ZIP_COPY_BUFFER];
    let copied =
        copy_through(&mut reader, &mut out, &mut buf).and_then(|_| out.into_file().sync_all());
    let holds = copied.is_ok() && holds_backup_of(path, store);
    if !holds {
        crate::host_fs::remove_file(path)?;
    }
    copied.map(|()| holds)
}

/// Move the backups `staging` holds into the vault's backup folder `target`:
/// the whole folder at once when `target` is not there yet, else each zip
/// into its `saves/` under its name or, when that is taken, the next free
/// number (`<stem>_2.zip`). Nothing is replaced. `staging` goes once they are
/// in.
fn place_staged_backups(staging: &Path, target: &Path) -> Result<()> {
    merge_or_move(staging, target, |dir| crate::host_fs::remove_dir_all(dir))
}

fn merge_or_move(
    staging: &Path,
    target: &Path,
    remove_empty: impl FnOnce(&Path) -> std::io::Result<()>,
) -> Result<()> {
    let mut moved_files = Vec::new();
    let mut made_saves = false;
    let mut renames = Renames::default();
    if !real_directory(staging)? {
        return Ok(());
    }
    if !real_directory(target)? {
        return match rename_durable(staging, target) {
            Ok(()) => Ok(()),
            Err(error) => {
                if matches!(error, RenameError::Unflushed(_)) {
                    let _ = rename_durable(target, staging);
                }
                Err(error.into())
            }
        };
    }
    let (from_dir, to_dir) = (zips_dir(staging, true), zips_dir(target, true));
    let moved = (|| -> Result<()> {
        if !real_directory(&from_dir)? {
            return Ok(remove_empty(staging)?);
        }
        if !real_directory(&to_dir)? {
            crate::host_fs::create_dir_private(&to_dir)?;
            renames.name_changed(&to_dir);
            made_saves = true;
        }
        for entry in crate::host_fs::read_dir(&from_dir)? {
            let entry = entry?;
            if !entry.file_type()?.host_is_file() {
                continue;
            }
            let Some(file) = entry.file_name().to_str().map(str::to_string) else {
                continue;
            };
            let from = entry.path();
            let to = if staging.parent() == Some(target) {
                // The external record already names this file. A concurrent
                // writer must cause rollback, never a second rename.
                let to = to_dir.join(file);
                renames.rename(&from, &to).map_err(refused)?;
                to
            } else {
                move_free(&from, &to_dir, &file, &mut renames)?
            };
            moved_files.push((from, to));
        }
        renames.flush()?;
        Ok(remove_empty(staging)?)
    })();
    if let Err(error) = moved {
        // Recovery may retry this merge. Move the files back rather than
        // discarding the only remaining copy, without replacing any file.
        let mut back = Renames::default();
        for (from, to) in moved_files {
            let _ = back.rename(&to, &from);
        }
        let _ = back.flush();
        if made_saves {
            let _ = crate::host_fs::remove_dir(&to_dir);
        }
        return Err(error);
    }
    Ok(())
}

/// Move `from` into `dir` as `file`, or the next free number of it, through
/// `renames`.
fn move_free(from: &Path, dir: &Path, file: &str, renames: &mut Renames) -> Result<PathBuf> {
    let stem = file.strip_suffix(".zip").unwrap_or(file);
    let mut name = file.to_string();
    for number in 2u32.. {
        let to = dir.join(&name);
        match renames.rename(from, &to) {
            Ok(()) => return Ok(to),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                name = numbered_name(stem, number);
            }
            Err(error) => return Err(refused(error)),
        }
    }
    unreachable!("a free name is found before the numbers run out")
}

#[cfg(test)]
mod tests {
    use zip::ZipArchive;

    use super::*;
    use crate::settings::VaultSettings;
    use crate::test_support::{data_folder_with, dir_bytes, test_job_id, ZipBytes, FAST_KDF};
    use crate::vault::{
        back_up_now, close_vault, create_vault, export_store_zip, import_store, list_backups,
        open_vault, probe_import_zip, ImportedStore, StoreExportInclude,
    };

    const PW: &[u8] = b"pass-word-ok";

    fn sample_settings(id: &str, name: &str) -> VaultSettings {
        toml::from_str(&format!(
            "[vault]\nid = \"{id}\"\ndisplay_name = \"{name}\"\norder = 1\n"
        ))
        .unwrap()
    }

    /// Make the vault `id` from the `.zip` at `path`.
    fn import(root: &DataFolder, id: &str, path: &Path, keep_backups: bool) -> ImportedStore {
        let settings = sample_settings(id, id);
        let source = path.to_str().unwrap();
        import_store(root, settings, source, None, keep_backups, &test_job_id()).unwrap()
    }

    /// A vault `notes` with a backup its close wrote and a pinned one, exported
    /// with its backups into `out`.
    fn exported_with_backups(root: &DataFolder, out: &Path) -> PathBuf {
        create_vault(root, sample_settings("notes", "Notes"), PW, FAST_KDF).unwrap();
        open_vault(root, "notes", PW).unwrap();
        close_vault(root, "notes").unwrap();
        back_up_now(root, "notes", &test_job_id()).unwrap();
        let include = StoreExportInclude {
            backups: crate::BackupScope::InUse,
        };
        export_store_zip(root, "notes", include, out, &test_job_id())
            .unwrap()
            .path
    }

    fn entry_names(zip: &Path) -> Vec<String> {
        let archive = ZipArchive::new(crate::host_fs::File::open(zip).unwrap()).unwrap();
        archive.file_names().map(str::to_string).collect()
    }

    #[test]
    fn an_export_carries_every_backup_beside_its_vault_folder_only_when_asked() {
        let (_tmp, root) = data_folder_with(&[]);
        let out = tempfile::tempdir().unwrap();
        let zip = exported_with_backups(&root, out.path());
        let listed = list_backups(&root, "notes").unwrap();
        assert_eq!(listed.len(), 2);
        let names = entry_names(&zip);
        for backup in &listed {
            let member = format!("Notes-upriv/upriv-backups/{}", backup.file_name);
            assert!(names.contains(&member), "{member} in {names:?}");
        }
        // Still a store copy, and its probe counts what it carries.
        let read = probe_import_zip(&root, zip.to_str().unwrap()).unwrap();
        assert_eq!((read.backups, read.other_items), (2, 0));
        assert_eq!(read.vault_name.as_deref(), Some("Notes"));

        let plain = export_store_zip(
            &root,
            "notes",
            Default::default(),
            out.path(),
            &test_job_id(),
        )
        .unwrap()
        .path;
        assert!(!entry_names(&plain)
            .iter()
            .any(|name| name.contains(".upriv-meta")));
        let read = probe_import_zip(&root, plain.to_str().unwrap()).unwrap();
        assert_eq!(read.backups, 0);
    }

    /// Import `zip` with its backups as the vault `id`. How many were left
    /// out, and the file names of those that came in.
    fn brought(root: &DataFolder, id: &str, zip: &ZipBytes) -> (usize, Vec<String>) {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("Notes-upriv.zip");
        crate::host_fs::write(&path, &zip.0).unwrap();
        let imported = import(root, id, &path, true);
        assert_eq!(imported.parts_damaged, 0, "{id}");
        assert!(!staging_dir(root, id).unwrap().host_exists(), "{id}");
        open_vault(root, id, PW).unwrap();
        close_vault(root, id).unwrap();
        let mut names: Vec<String> = list_backups(root, id)
            .unwrap()
            .into_iter()
            .filter(|backup| backup.pinned)
            .map(|backup| backup.file_name)
            .collect();
        names.sort();
        (imported.backups_left_out, names)
    }

    /// Whatever is wrong with a backup leaves out that backup, counted, and
    /// nothing else: the vault and its other backups come in.
    #[test]
    fn a_backup_never_costs_the_vault_or_another_backup() {
        let (_tmp, root) = data_folder_with(&[]);
        let out = tempfile::tempdir().unwrap();
        let zip = exported_with_backups(&root, out.path());
        let zip = ZipBytes(crate::host_fs::read(zip).unwrap());
        let mut listed = list_backups(&root, "notes").unwrap();
        listed.sort_by(|a, b| a.file_name.cmp(&b.file_name));
        let [first, second] = &listed[..] else {
            panic!("two backups")
        };
        let both = [first.file_name.clone(), second.file_name.clone()];
        let member = |name: &str| format!("Notes-upriv/{CARRIED_BACKUPS_DIR}/{name}");
        assert_eq!(brought(&root, "whole", &zip), (0, both.to_vec()));
        for (id, damaged) in [
            ("flipped", zip.clone().damage(&first.file_name, 200)),
            ("gone", zip.clone().damage_header(&first.file_name)),
            ("cut", zip.clone().cut(&first.file_name, 100)),
        ] {
            assert_eq!(
                brought(&root, id, &damaged),
                (1, vec![both[1].clone()]),
                "{id}"
            );
        }
        // A zip that is no backup, and a backup of another vault.
        create_vault(&root, sample_settings("other", "Other"), PW, FAST_KDF).unwrap();
        back_up_now(&root, "other", &test_job_id()).unwrap();
        let of_another = list_backups(&root, "other").unwrap().remove(0).path;
        let of_another = crate::host_fs::read(of_another).unwrap();
        let more = zip.with(
            |_| true,
            &[
                (&member("junk.zip"), b"not a zip"),
                (&member("other.zip"), &of_another),
            ],
        );
        assert_eq!(brought(&root, "more", &more), (2, both.to_vec()));

        // What the vault leaves of the most its `.zip` may unpack to is the
        // backups', and one past it stays out. A first one that is no backup
        // takes its share too.
        let bodies = listed.iter().map(|backup| {
            let body = crate::host_fs::read(&backup.path).unwrap();
            (member(&backup.file_name), body)
        });
        let bodies: Vec<(String, Vec<u8>)> = bodies.collect();
        let junk = member("junk.zip");
        let padded = zip.with(
            |name| !name.contains(CARRIED_BACKUPS_DIR),
            &[
                (&junk, b"not a zip"),
                (&bodies[0].0, &bodies[0].1),
                (&bodies[1].0, &bodies[1].1),
            ],
        );
        let store = dir_bytes(&root.vault_store_dir("notes").unwrap());
        let notice = Path::new(crate::store::STORE_DANGER_FILE_NAME);
        let store: usize = store
            .iter()
            .filter(|(path, _)| *path != notice)
            .map(|(_, body)| body.len())
            .sum();
        let most = 8 * padded.0.len() - store;
        let one = most - bodies[0].1.len();
        let two = one - bodies[1].1.len();
        for (id, declared, came_in) in [("two", two, 2), ("one", two + 1, 1), ("none", one + 1, 0)]
        {
            let zip = padded.clone().declare("junk.zip", declared as u32);
            let (left_out, names) = brought(&root, id, &zip);
            assert_eq!((left_out, names.len()), (3 - came_in, came_in), "{id}");
        }
    }

    #[test]
    fn an_import_brings_the_backups_into_the_new_vault_only_when_asked() {
        let (_tmp, root) = data_folder_with(&[]);
        let out = tempfile::tempdir().unwrap();
        let zip = exported_with_backups(&root, out.path());

        let target = root.backups_dir("copy").unwrap();
        let persistence =
            crate::vault::persistence::persistence_path(root.vault_dir("copy").unwrap());
        crate::paths::observe_atomic_writes(Some(Box::new(move || {
            assert!(!target.exists() || persistence.is_file());
        })));
        import(&root, "copy", &zip, true);
        crate::paths::observe_atomic_writes(None);
        assert!(!creating_marker_path(&root.backups_dir("copy").unwrap()).exists());
        let brought = list_backups(&root, "copy").unwrap();
        assert_eq!(brought.len(), 2);
        assert_eq!(brought.iter().filter(|backup| backup.pinned).count(), 2);
        assert!(brought.iter().all(|backup| backup.key.starts_with("data/")));
        assert!(!staging_dir(&root, "copy").unwrap().host_exists());
        // Never recorded as written by the new vault, so never rotated.
        let saved = crate::vault::load_vault_persistence(root.vault_dir("copy").unwrap())
            .unwrap()
            .unwrap();
        assert!(saved.backups_written.is_empty());

        // One the person turned off is not one left out.
        assert_eq!(import(&root, "bare", &zip, false).backups_left_out, 0);
        assert!(list_backups(&root, "bare").unwrap().is_empty());
        assert!(!root.backups_dir("bare").unwrap().host_exists());
    }

    /// The export leaves the folder's file out, and the new vault's default
    /// folder gets one of its own.
    #[test]
    fn the_backups_an_import_brings_make_a_folder_with_an_id_of_its_own() {
        use crate::folder_list::{folder_file::folder_id, FOLDER_FILE_NAME};
        let (_tmp, root) = data_folder_with(&[]);
        let out = tempfile::tempdir().unwrap();
        let zip = exported_with_backups(&root, out.path());
        let names = entry_names(&zip);
        assert!(!names.iter().any(|name| name.ends_with(FOLDER_FILE_NAME)));

        let (_other_tmp, other) = data_folder_with(&[]);
        import(&other, "copy", &zip, true);
        assert_eq!(list_backups(&other, "copy").unwrap().len(), 2);
        let [first, second] =
            [&root, &other].map(|root| folder_id(&root.backups_folder()).unwrap().unwrap());
        assert_ne!(first, second);
    }

    #[cfg(unix)]
    #[test]
    fn import_never_writes_through_a_staging_link() {
        let (_tmp, root) = data_folder_with(&[]);
        let out = tempfile::tempdir().unwrap();
        let zip = exported_with_backups(&root, out.path());
        let outside = tempfile::tempdir().unwrap();
        let staging = staging_dir(&root, "copy").unwrap();
        std::os::unix::fs::symlink(outside.path(), &staging).unwrap();
        assert_eq!(import(&root, "copy", &zip, true).backups_left_out, 2);
        assert_eq!(std::fs::read_dir(outside.path()).unwrap().count(), 0);
        assert!(staging.is_symlink());
        assert!(!root.backups_dir("copy").unwrap().host_exists());
    }

    #[test]
    fn unrelated_staging_survives_failed_and_successful_imports() {
        let (_tmp, root) = data_folder_with(&[]);
        let out = tempfile::tempdir().unwrap();
        let zip = exported_with_backups(&root, out.path());
        let staging = staging_dir(&root, "copy").unwrap();
        std::fs::create_dir(&staging).unwrap();
        let sentinel = staging.join("unrelated");
        std::fs::write(&sentinel, b"keep").unwrap();
        let settings = sample_settings("copy", "Copy");
        let refused = super::super::import::import_store_zip(
            &root,
            settings,
            b"invalid",
            true,
            &test_job_id(),
        );
        assert!(refused.is_err());
        assert_eq!(std::fs::read(&sentinel).unwrap(), b"keep");
        assert_eq!(import(&root, "copy", &zip, true).backups_left_out, 2);
        assert_eq!(std::fs::read(&sentinel).unwrap(), b"keep");
        assert!(!root.backups_dir("copy").unwrap().host_exists());
    }

    #[test]
    fn failed_staging_cleanup_rolls_back_only_new_backups() {
        let tmp = tempfile::tempdir().unwrap();
        let staging = tmp.path().join(".copy.importing");
        let target = tmp.path().join("copy");
        let (brought, saves) = (staging.join("saves"), target.join("saves"));
        for dir in [&brought, &saves] {
            std::fs::create_dir_all(dir).unwrap();
        }
        std::fs::write(saves.join("a.zip"), b"original").unwrap();
        std::fs::write(brought.join("a.zip"), b"new").unwrap();
        let result = merge_or_move(&staging, &target, |_| {
            assert!(saves.join("a_2.zip").is_file());
            Err(std::io::ErrorKind::PermissionDenied.into())
        });
        assert!(result.is_err());
        assert_eq!(std::fs::read(saves.join("a.zip")).unwrap(), b"original");
        assert!(!saves.join("a_2.zip").exists());
        assert_eq!(std::fs::read(brought.join("a.zip")).unwrap(), b"new");
        place_staged_backups(&staging, &target).unwrap();
        assert_eq!(std::fs::read(saves.join("a_2.zip")).unwrap(), b"new");
    }

    #[cfg(unix)]
    #[test]
    fn backups_whose_new_names_may_not_be_on_the_disk_go_back_to_the_staging() {
        for target_is_there in [false, true] {
            let tmp = tempfile::tempdir().unwrap();
            let staging = tmp.path().join(".copy.importing");
            let target = tmp.path().join("copy");
            let brought = staging.join("saves");
            crate::host_fs::create_dir_all_private(&brought).unwrap();
            crate::host_fs::write(brought.join("a.zip"), b"brought").unwrap();
            if target_is_there {
                crate::host_fs::create_dir_all_private(&target).unwrap();
            }
            crate::paths::fail_name_flushes(1);
            assert!(place_staged_backups(&staging, &target).is_err());
            assert!(brought.join("a.zip").host_is_file(), "{target_is_there}");
            assert!(!target.join("saves").host_exists(), "{target_is_there}");

            place_staged_backups(&staging, &target).unwrap();
            assert!(target.join("saves/a.zip").host_is_file());
        }
    }

    #[test]
    fn staged_backups_never_replace_a_zip_already_in_the_folder() {
        let tmp = tempfile::tempdir().unwrap();
        let staging = tmp.path().join(".copy.importing");
        let target = tmp.path().join("copy");
        let (brought, saves) = (staging.join("saves"), target.join("saves"));
        for dir in [&brought, &saves] {
            crate::host_fs::create_dir_all_private(dir).unwrap();
        }
        crate::host_fs::write(brought.join("a.zip"), b"brought").unwrap();
        crate::host_fs::write(brought.join("b.zip"), b"another").unwrap();
        crate::host_fs::write(saves.join("a.zip"), b"already here").unwrap();

        place_staged_backups(&staging, &target).unwrap();
        let read = |name: &str| crate::host_fs::read(saves.join(name)).unwrap();
        assert_eq!(read("a.zip"), b"already here");
        assert_eq!(read("a_2.zip"), b"brought");
        assert_eq!(read("b.zip"), b"another");
        assert!(!staging.host_exists());
    }

    #[test]
    fn staged_backups_go_beside_the_zips_that_rotate() {
        let tmp = tempfile::tempdir().unwrap();
        let staging = tmp.path().join(".copy.importing");
        let target = tmp.path().join("copy");
        crate::host_fs::create_dir_all_private(staging.join("saves")).unwrap();
        crate::host_fs::write(staging.join("saves/a.zip"), b"brought").unwrap();
        crate::host_fs::create_dir_all_private(target.join("rotating")).unwrap();
        crate::host_fs::write(target.join("rotating/a.zip"), b"a close's").unwrap();

        place_staged_backups(&staging, &target).unwrap();
        assert_eq!(
            crate::host_fs::read(target.join("saves/a.zip")).unwrap(),
            b"brought"
        );
        assert_eq!(
            crate::host_fs::read(target.join("rotating/a.zip")).unwrap(),
            b"a close's"
        );
        assert!(!staging.host_exists());
    }

    #[test]
    fn staged_backups_become_the_folder_when_it_is_not_there_yet() {
        let tmp = tempfile::tempdir().unwrap();
        let staging = tmp.path().join(".copy.importing");
        let target = tmp.path().join("copy");
        crate::host_fs::create_dir_all_private(staging.join("saves")).unwrap();
        crate::host_fs::write(staging.join("saves/a.zip"), b"brought").unwrap();
        for _ in 0..2 {
            place_staged_backups(&staging, &target).unwrap();
            assert!(target.join("saves/a.zip").host_is_file());
            assert!(!staging.host_exists());
        }
    }

    #[test]
    fn a_stopped_import_leaves_no_vault_and_no_backup_behind() {
        let (_tmp, root) = data_folder_with(&[]);
        let out = tempfile::tempdir().unwrap();
        let zip = exported_with_backups(&root, out.path());
        let id = test_job_id();
        let stopping = id.clone();
        crate::paths::observe_atomic_writes(Some(Box::new(move || {
            let _ = crate::session::stop_job(&stopping);
        })));
        let settings = sample_settings("copy", "Copy");
        let imported = import_store(&root, settings, zip.to_str().unwrap(), None, true, &id);
        crate::paths::observe_atomic_writes(None);
        assert!(
            matches!(imported, Err(UprivError::JobStopped)),
            "{imported:?}"
        );
        assert!(!root.vault_dir("copy").unwrap().host_exists());
        assert!(!root.backups_dir("copy").unwrap().host_exists());
        assert!(!staging_dir(&root, "copy").unwrap().host_exists());
    }

    #[test]
    fn two_backups_of_one_name_take_the_next_number_ignoring_case() {
        let mut names = CarriedNames::new();
        assert_eq!(names.member("a.zip"), "a.zip");
        assert_eq!(names.member("A.zip"), "A_2.zip");
        assert_eq!(names.member("a.zip"), "a_3.zip");
        assert_eq!(names.member("a.zip"), "a_4.zip");
    }
}
