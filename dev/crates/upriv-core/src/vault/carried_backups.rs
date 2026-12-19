//! The backups a vault's store `.zip` export carries when the person asks
//! for them: each backup zip byte for byte in `.upriv-meta/backups/` beside
//! the vault folder (a save in `.upriv-meta/backups/saves/`), and how an
//! import brings them into the new vault's backups in the data folder.
//!
//! A store copy keeps the vault's identity, so the zips it brings are that
//! vault's backups: they are listed in its data folder section, never
//! recorded as written by it, and so never rotated.

use std::collections::BTreeSet;
use std::io::{Read, Seek, Write};
use std::path::{Path, PathBuf};

use zip::ZipArchive;

use crate::error::{Result, UprivError};
use crate::host_fs::HostFsQuery;
use crate::logging::{log_event, LogLevel};
use crate::paths::DataFolder;
use crate::session::Job;
use crate::store::META_DIR;

use super::backup::{holds_backup_of, is_zip_file_name, SAVES_DIR};
use super::unfinished::creating_marker_path;
use super::zip_io::StoreEnvelope;

/// The folder under `.upriv-meta/` that holds the backups an export carries.
pub(crate) const CARRIED_BACKUPS_DIR: &str = "backups";

/// One backup an export carries: the zip at `path`, as `member` under
/// `.upriv-meta/backups/` (its file name, or `saves/<file>` for a save).
#[derive(Debug, Clone)]
pub(crate) struct CarriedBackup {
    pub(crate) member: String,
    pub(crate) path: PathBuf,
}

impl CarriedBackup {
    /// Whether it goes in `saves/`.
    pub(crate) fn saved(&self) -> bool {
        self.member.starts_with(&format!("{SAVES_DIR}/"))
    }

    /// Its path relative to the package folder:
    /// `.upriv-meta/backups/<member>`.
    pub(crate) fn package_path(&self) -> String {
        format!("{META_DIR}/{CARRIED_BACKUPS_DIR}/{}", self.member)
    }
}

/// The names `(saved, file)` take in an export: each its own file name, or
/// the next free number (`<stem>_2.zip`) when another backup took it (two
/// folders can hold zips of the same name). Ignoring case, so the export
/// unzips the same on every system.
pub(crate) struct CarriedNames {
    used: BTreeSet<String>,
}

impl CarriedNames {
    pub(crate) fn new() -> Self {
        Self {
            used: BTreeSet::new(),
        }
    }

    pub(crate) fn member(&mut self, saved: bool, file: &str) -> String {
        let folder = if saved {
            format!("{SAVES_DIR}/")
        } else {
            String::new()
        };
        let stem = file.strip_suffix(".zip").unwrap_or(file);
        let mut name = file.to_string();
        let mut number = 2u32;
        while !self.used.insert(format!("{folder}{name}").to_lowercase()) {
            name = format!("{stem}_{number}.zip");
            number += 1;
        }
        format!("{folder}{name}")
    }
}

/// `(saved, file)` of the carried backup that `rest`, a path under
/// `.upriv-meta/`, names: `backups/<file>` or `backups/saves/<file>`, with a
/// zip file name every system holds. `None` for anything else.
pub(crate) fn carried_backup_name(rest: &str) -> Option<(bool, &str)> {
    let rest = rest.strip_prefix(CARRIED_BACKUPS_DIR)?.strip_prefix('/')?;
    let (saved, file) = match rest
        .strip_prefix(SAVES_DIR)
        .and_then(|rest| rest.strip_prefix('/'))
    {
        Some(file) => (true, file),
        None => (false, rest),
    };
    (!file.contains('/') && is_zip_file_name(file)).then_some((saved, file))
}

/// How many backups the store zip whose entries are `names` carries, in the
/// package `envelope` names.
pub(crate) fn count_carried_backups<'a>(
    envelope: &StoreEnvelope,
    names: impl IntoIterator<Item = &'a str>,
) -> usize {
    names
        .into_iter()
        .filter(|name| !name.ends_with('/'))
        .filter_map(|name| envelope.package().meta(name))
        .filter(|rest| carried_backup_name(rest).is_some())
        .count()
}

/// Where an import stages the backups it brings for the vault `vault_id`
/// before the vault is whole: `upriv-backups/.<id>.importing/`, a name no
/// vault's folder takes, so a cut-off import never reads as a vault that
/// has backups.
pub(crate) fn staging_dir(root: &DataFolder, vault_id: &str) -> Result<PathBuf> {
    let id = crate::paths::vault_id_component(vault_id)?;
    Ok(root.backups_container().join(format!(".{id}.importing")))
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
    if real_directory(staging.parent().expect("backup container"))? && owned(staging, token)? {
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
    if !real_directory(staging.parent().expect("backup container"))? || !owned(staging, token)? {
        return Err(UprivError::VaultStoreInvalid {
            path: staging.to_owned(),
            detail: "missing import backup marker".into(),
        });
    }
    place_staged_backups(staging, target)
}

/// Called only for a matching vault marker and device record.
pub(super) fn recover_staged(root: &DataFolder, id: &str, token: &str) -> Result<()> {
    let staging = staging_dir(root, id)?;
    if !real_directory(&root.backups_container())? {
        return Ok(());
    }
    let dir = root.vault_dir(id)?;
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

/// Copy each backup the store zip `reader` carries into `staging` (`saves/`
/// for a save), as the next part of `job`. A zip stays only when it holds a
/// backup of the vault whose store is `store`; another is removed and logged
/// by count. Returns how many stayed.
pub(crate) fn stage_carried_backups<R: Read + Seek>(
    reader: R,
    store: &Path,
    staging: &Path,
    token: &str,
    job: &Job,
) -> Result<usize> {
    let mut archive = ZipArchive::new(reader).map_err(|error| zip_failed(staging, error))?;
    let Some(envelope) = StoreEnvelope::find(&archive) else {
        return Ok(0);
    };
    let mut started = false;
    let mut staged = 0usize;
    let mut left_out = 0usize;
    let mut buf = vec![0u8; 1024 * 1024];
    for index in 0..archive.len() {
        job.ensure_running()?;
        let mut entry = archive
            .by_index(index)
            .map_err(|error| zip_failed(staging, error))?;
        if !entry.is_file() {
            continue;
        }
        let name = entry.name().replace('\\', "/");
        let Some((saved, file)) = envelope.package().meta(&name).and_then(carried_backup_name)
        else {
            continue;
        };
        let dir = if saved {
            staging.join(SAVES_DIR)
        } else {
            staging.to_path_buf()
        };
        if !started {
            ensure_directory(staging.parent().expect("backup container"))?;
            crate::host_fs::create_dir_private(staging)?;
            let marker = creating_marker_path(staging);
            let mut file =
                match crate::paths::open_nofollow(&marker, crate::paths::NofollowMode::CreateNew) {
                    Ok(file) => file,
                    Err(error) => {
                        let _ = crate::host_fs::remove_dir(staging);
                        return Err(error.into());
                    }
                };
            if let Err(error) = file
                .write_all(token.as_bytes())
                .and_then(|_| file.sync_all())
            {
                drop(file);
                let _ = crate::host_fs::remove_file(&marker);
                let _ = crate::host_fs::remove_dir(staging);
                return Err(error.into());
            }
            started = true;
        }
        if saved {
            ensure_directory(&dir)?;
        }
        let out = dir.join(file);
        let mut created = match crate::host_fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&out)
        {
            Ok(created) => created,
            // The archive names the same zip twice.
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                left_out += 1;
                continue;
            }
            Err(error) => return Err(error.into()),
        };
        let copied = (|| -> Result<()> {
            let mut source = job.progress_reader(&mut entry);
            loop {
                let read = source
                    .read(&mut buf)
                    .map_err(|error| zip_failed(&out, error))?;
                if read == 0 {
                    break;
                }
                created.write_all(&buf[..read])?;
            }
            created.flush()?;
            created.sync_all()?;
            Ok(())
        })();
        drop(created);
        if let Err(error) = copied {
            let _ = crate::host_fs::remove_file(&out);
            return Err(error);
        }
        if holds_backup_of(&out, store) {
            staged += 1;
        } else {
            crate::host_fs::remove_file(&out)?;
            left_out += 1;
        }
    }
    if left_out > 0 {
        let count = left_out.to_string();
        log_event(
            LogLevel::Warn,
            "import_backups_left_out",
            &[("count", count.as_str())],
        );
    }
    if started && staged == 0 {
        remove_staged(staging, token)?;
    }
    Ok(staged)
}

/// Move what `staging` holds into the vault's backup folder `target`: the
/// whole folder at once when `target` is not there yet, else each zip into
/// it (`saves/` for a save) under its name or, when that is taken, the next
/// free number (`<stem>_2.zip`). Nothing is replaced. `staging` goes once
/// empty.
fn place_staged_backups(staging: &Path, target: &Path) -> Result<()> {
    merge_or_move(staging, target, |dir| crate::host_fs::remove_dir_all(dir))
}

fn merge_or_move(
    staging: &Path,
    target: &Path,
    remove_empty: impl FnOnce(&Path) -> std::io::Result<()>,
) -> Result<()> {
    let mut moved_files = Vec::new();
    let mut made_saves = None;
    if !real_directory(staging)? {
        return Ok(());
    }
    if !real_directory(target)? {
        crate::host_fs::rename_no_replace(staging, target)?;
        return Ok(());
    }
    let moved = (|| -> Result<()> {
        for saved in [false, true] {
            let (from_dir, to_dir) = if saved {
                (staging.join(SAVES_DIR), target.join(SAVES_DIR))
            } else {
                (staging.to_path_buf(), target.to_path_buf())
            };
            if !real_directory(&from_dir)? {
                continue;
            }
            if saved && !real_directory(&to_dir)? {
                crate::host_fs::create_dir_private(&to_dir)?;
                made_saves = Some(to_dir.clone());
            }
            for entry in crate::host_fs::read_dir(&from_dir)? {
                let entry = entry?;
                if !entry.file_type()?.host_is_file() {
                    continue;
                }
                let Some(file) = entry.file_name().to_str().map(str::to_string) else {
                    continue;
                };
                if entry.path() == creating_marker_path(staging) {
                    continue;
                }
                let from = entry.path();
                let to = move_free(&from, &to_dir, &file)?;
                moved_files.push((from, to));
            }
        }
        remove_empty(staging)?;
        Ok(())
    })();
    if let Err(error) = moved {
        // Recovery may retry this merge. Move the files back rather than
        // discarding the only remaining copy, without replacing any file.
        for (from, to) in moved_files {
            let _ = crate::host_fs::rename_no_replace(to, from);
        }
        if let Some(dir) = made_saves {
            let _ = crate::host_fs::remove_dir(dir);
        }
        return Err(error);
    }
    Ok(())
}

/// Move `from` into `dir` as `file`, or the next free number of it.
fn move_free(from: &Path, dir: &Path, file: &str) -> Result<PathBuf> {
    let stem = file.strip_suffix(".zip").unwrap_or(file);
    let mut name = file.to_string();
    for number in 2u32.. {
        let to = dir.join(&name);
        match crate::host_fs::rename_no_replace(from, &to) {
            Ok(()) => return Ok(to),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                name = format!("{stem}_{number}.zip");
            }
            Err(error) => return Err(error.into()),
        }
    }
    unreachable!("a free name is found before the numbers run out")
}

fn zip_failed(path: &Path, error: impl std::fmt::Display) -> UprivError {
    UprivError::VaultStoreInvalid {
        path: path.to_path_buf(),
        detail: format!("zip: {error}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::VaultConfig;
    use crate::test_support::{data_folder_with, test_job_id, FAST_KDF};
    use crate::vault::{
        close_vault, create_vault, export_store_zip, import_store_from_archive_path, list_backups,
        open_vault, read_import_zip_settings, save_backup_now, StoreExportInclude,
    };

    const PW: &[u8] = b"pass-word-ok";

    fn sample_config(id: &str, name: &str) -> VaultConfig {
        toml::from_str(&format!(
            "[vault]\nid = \"{id}\"\ndisplay_name = \"{name}\"\norder = 1\n"
        ))
        .unwrap()
    }

    /// A vault `notes` with a backup its close wrote and a save, exported
    /// with its backups into `out`.
    fn exported_with_backups(root: &DataFolder, out: &Path) -> PathBuf {
        create_vault(root, sample_config("notes", "Notes"), PW, FAST_KDF).unwrap();
        open_vault(root, "notes", PW).unwrap();
        close_vault(root, "notes").unwrap();
        save_backup_now(root, "notes", &test_job_id()).unwrap();
        let include = StoreExportInclude {
            backups: true,
            ..Default::default()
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
            let folder = if backup.saved { "saves/" } else { "" };
            let member = format!(
                "Notes-upriv/.upriv-meta/backups/{folder}{}",
                backup.file_name
            );
            assert!(names.contains(&member), "{member} in {names:?}");
        }
        // Still a store copy, and its probe counts what it carries.
        let read = read_import_zip_settings(&root, zip.to_str().unwrap()).unwrap();
        assert_eq!(read.backups, 2);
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
        let read = read_import_zip_settings(&root, plain.to_str().unwrap()).unwrap();
        assert_eq!(read.backups, 0);
    }

    #[test]
    fn an_import_brings_the_backups_into_the_new_vault_only_when_asked() {
        let (_tmp, root) = data_folder_with(&[]);
        let out = tempfile::tempdir().unwrap();
        let zip = exported_with_backups(&root, out.path());
        let path = zip.to_str().unwrap();

        let target = root.backups_dir("copy").unwrap();
        let persistence =
            crate::vault::persistence::persistence_path(root.vault_dir("copy").unwrap());
        crate::paths::observe_atomic_writes(Some(Box::new(move || {
            assert!(!target.exists() || persistence.is_file());
        })));
        import_store_from_archive_path(
            &root,
            sample_config("copy", "Copy"),
            path,
            true,
            &test_job_id(),
        )
        .unwrap();
        crate::paths::observe_atomic_writes(None);
        assert!(!creating_marker_path(&root.backups_dir("copy").unwrap()).exists());
        let brought = list_backups(&root, "copy").unwrap();
        assert_eq!(brought.len(), 2);
        assert_eq!(brought.iter().filter(|backup| backup.saved).count(), 1);
        assert!(brought.iter().all(|backup| backup.key.starts_with("data/")));
        assert!(!staging_dir(&root, "copy").unwrap().host_exists());
        // Never recorded as written by the new vault, so never rotated.
        let saved = crate::vault::load_vault_persistence(root.vault_dir("copy").unwrap())
            .unwrap()
            .unwrap();
        assert!(saved.backups_written.is_empty());

        import_store_from_archive_path(
            &root,
            sample_config("bare", "Bare"),
            path,
            false,
            &test_job_id(),
        )
        .unwrap();
        assert!(list_backups(&root, "bare").unwrap().is_empty());
        assert!(!root.backups_dir("bare").unwrap().host_exists());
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
        assert!(import_store_from_archive_path(
            &root,
            sample_config("copy", "Copy"),
            zip.to_str().unwrap(),
            true,
            &test_job_id()
        )
        .is_err());
        assert_eq!(std::fs::read_dir(outside.path()).unwrap().count(), 0);
        assert!(staging.is_symlink());
        assert!(!root.vault_dir("copy").unwrap().host_exists());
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
        assert!(crate::vault::import_store_zip(
            &root,
            sample_config("copy", "Copy"),
            b"invalid",
            false,
            &test_job_id()
        )
        .is_err());
        assert_eq!(std::fs::read(&sentinel).unwrap(), b"keep");
        let import = |keep| {
            import_store_from_archive_path(
                &root,
                sample_config("copy", "Copy"),
                zip.to_str().unwrap(),
                keep,
                &test_job_id(),
            )
        };
        assert!(import(true).is_err());
        assert_eq!(std::fs::read(&sentinel).unwrap(), b"keep");
        assert!(!root.vault_dir("copy").unwrap().host_exists());
        import(false).unwrap();
        assert_eq!(std::fs::read(&sentinel).unwrap(), b"keep");
        assert!(!root.backups_dir("copy").unwrap().host_exists());
    }

    #[test]
    fn failed_staging_cleanup_rolls_back_only_new_backups() {
        let tmp = tempfile::tempdir().unwrap();
        let staging = tmp.path().join(".copy.importing");
        let target = tmp.path().join("copy");
        for dir in [&staging, &target] {
            std::fs::create_dir(dir).unwrap();
        }
        std::fs::write(target.join("a.zip"), b"original").unwrap();
        std::fs::write(staging.join("a.zip"), b"new").unwrap();
        let result = merge_or_move(&staging, &target, |_| {
            assert!(target.join("a_2.zip").is_file());
            Err(std::io::ErrorKind::PermissionDenied.into())
        });
        assert!(result.is_err());
        assert_eq!(std::fs::read(target.join("a.zip")).unwrap(), b"original");
        assert!(!target.join("a_2.zip").exists());
        assert_eq!(std::fs::read(staging.join("a.zip")).unwrap(), b"new");
        place_staged_backups(&staging, &target).unwrap();
        assert_eq!(std::fs::read(target.join("a_2.zip")).unwrap(), b"new");
    }

    #[test]
    fn staged_backups_never_replace_a_zip_already_in_the_folder() {
        let tmp = tempfile::tempdir().unwrap();
        let staging = tmp.path().join(".copy.importing");
        let target = tmp.path().join("copy");
        crate::host_fs::create_dir_all_private(staging.join(SAVES_DIR)).unwrap();
        crate::host_fs::write(staging.join("a.zip"), b"brought").unwrap();
        crate::host_fs::write(staging.join(SAVES_DIR).join("b.zip"), b"brought save").unwrap();
        crate::host_fs::create_dir_all_private(&target).unwrap();
        crate::host_fs::write(target.join("a.zip"), b"already here").unwrap();

        place_staged_backups(&staging, &target).unwrap();
        assert_eq!(
            crate::host_fs::read(target.join("a.zip")).unwrap(),
            b"already here"
        );
        assert_eq!(
            crate::host_fs::read(target.join("a_2.zip")).unwrap(),
            b"brought"
        );
        assert_eq!(
            crate::host_fs::read(target.join(SAVES_DIR).join("b.zip")).unwrap(),
            b"brought save"
        );
        assert!(!staging.host_exists());
    }

    #[test]
    fn staged_backups_become_the_folder_when_it_is_not_there_yet() {
        let tmp = tempfile::tempdir().unwrap();
        let staging = tmp.path().join(".copy.importing");
        let target = tmp.path().join("copy");
        crate::host_fs::create_dir_all_private(&staging).unwrap();
        crate::host_fs::write(staging.join("a.zip"), b"brought").unwrap();
        place_staged_backups(&staging, &target).unwrap();
        assert!(target.join("a.zip").host_is_file());
        assert!(!staging.host_exists());
        place_staged_backups(&staging, &target).unwrap();
        assert!(target.join("a.zip").host_is_file());
    }

    #[test]
    fn a_zip_that_holds_no_backup_of_the_vault_is_left_out() {
        let (_tmp, root) = data_folder_with(&[]);
        let out = tempfile::tempdir().unwrap();
        let zip = exported_with_backups(&root, out.path());
        // The same export with one more zip, which holds no backup.
        let tampered = out.path().join("tampered.zip");
        {
            let mut source = ZipArchive::new(crate::host_fs::File::open(&zip).unwrap()).unwrap();
            let mut writer = zip::ZipWriter::new(std::fs::File::create(&tampered).unwrap());
            for index in 0..source.len() {
                writer
                    .raw_copy_file(source.by_index(index).unwrap())
                    .unwrap();
            }
            writer
                .start_file(
                    "Notes-upriv/.upriv-meta/backups/junk.zip",
                    zip::write::FileOptions::default(),
                )
                .unwrap();
            writer.write_all(b"not a zip").unwrap();
            writer.finish().unwrap();
        }
        import_store_from_archive_path(
            &root,
            sample_config("copy", "Copy"),
            tampered.to_str().unwrap(),
            true,
            &test_job_id(),
        )
        .unwrap();
        let folder = root.backups_dir("copy").unwrap();
        assert!(!folder.join("junk.zip").host_exists());
        assert_eq!(list_backups(&root, "copy").unwrap().len(), 2);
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
        let imported = import_store_from_archive_path(
            &root,
            sample_config("copy", "Copy"),
            zip.to_str().unwrap(),
            true,
            &id,
        );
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
    fn a_carried_backup_is_a_zip_name_in_backups_or_its_saves() {
        assert_eq!(
            carried_backup_name("backups/20260101120000-notes.zip"),
            Some((false, "20260101120000-notes.zip"))
        );
        assert_eq!(
            carried_backup_name("backups/saves/Trip.zip"),
            Some((true, "Trip.zip"))
        );
        for refused in [
            "backups/",
            "backups/notes.txt",
            "backups/deeper/notes.zip",
            "backups/saves/deeper/notes.zip",
            "backups/CON.zip",
            "config.toml",
            "backup.json",
        ] {
            assert_eq!(carried_backup_name(refused), None, "{refused}");
        }
    }

    #[test]
    fn two_backups_of_one_name_take_the_next_number_ignoring_case() {
        let mut names = CarriedNames::new();
        assert_eq!(names.member(false, "a.zip"), "a.zip");
        assert_eq!(names.member(false, "A.zip"), "A_2.zip");
        assert_eq!(names.member(false, "a.zip"), "a_3.zip");
        assert_eq!(names.member(true, "a.zip"), "saves/a.zip");
    }
}
