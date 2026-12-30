//! Portable export: `.zip` of `store/` (ciphertext). `.7z` is Plan B. A
//! plain-text `.zip`, or a `.7z` with no password, takes the data out
//! readable, not encrypted at all.
//!
//! An export writes `{display_name}-upriv.zip`, `{display_name}-sevenzip.7z`,
//! or `{display_name}-plain-text.zip` into the folder the person chose. Each
//! holds its package (`super::package`): an outer folder named like the file,
//! holding a vault folder named after the vault's id. An import names the vault
//! from the settings the file carries, so the file can be renamed. It never
//! replaces a file already using that name: it takes the next free number
//! instead (`{display_name}-upriv_2.zip`, with its outer package folder named
//! the same) and logs `vault_export_numbered`. Each
//! export runs as a job the UI can stop by its id (`job_stop`); a stopped or
//! failed export removes the file it was writing, overwriting a readable one
//! first, and returns the error ([`UprivError::JobStopped`] for a stop).

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use crate::error::{Result, UprivError};
use crate::host_fs::HostFsQuery;
use crate::lockfile::VaultLock;
use crate::logging::{log_event, LogLevel};
use crate::paths::DataFolder;
use crate::runtime_state::{hold_vault, UnfinishedWork};
use crate::session::{
    check_unlock_allowed, ensure_vault_session_closed, is_vault_closing_at, is_vault_open_at,
    record_unlock_failure, record_unlock_success, with_unlock_lock, with_vault_dir_lock, Job,
    JobKind, PreparingGuard,
};
use crate::settings::load_vault_settings;
use crate::settings::vault_settings::VaultSevenZipSection;
use crate::settings::VaultSettings;
use crate::store::{index_logical_hash, is_reserved_logical, open_store, VaultIndex};
use crate::time::utc_filename_stamp;

use super::backup::vault_id_log_field;
use super::carried_backups::carried_bytes;
use super::carried_settings::snapshot_settings_bytes;
use super::export_folder::{
    check_export_folder, ExportedFile, NumberedExportName, NumberedExportTarget,
};
use super::meta_folder::{meta_folder_files, ExportInclude};
use super::package::{export_stem, Package, PackageKind};
use super::partial::{wipe_partial_behind, PartialWork};
use super::persistence::record_store_hash;
use super::plain_zip::{stored_export_bytes, write_plain_zip};
use super::seven_zip_pack::{
    pack_logical_seven_zip_to_writer, plan_seven_zip_pack, sevenz_password, ArchiveLayout,
    LogicalSource, PackLimits, ReadableExport,
};
use super::unread::note_unread_blobs;
use super::zip_io::{store_zip_bytes, zip_store_with_settings_to_path, PacedFile, StoreEnvelope};

/// What closed-vault work touches, which decides what it refuses.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ClosedVaultUse {
    /// It reads the store (an export, Back up now, a copy into a new vault), so
    /// a pending password change refuses it.
    Store,
    /// It changes only the vault's backups (their delete): a vault in
    /// recovery may, as it may be deleted.
    Backups,
}

/// Closed vault plus the exclusive hold that refuses open, in this app and in
/// another, until the work that took it ([`ClosedVaultUse`]) returns.
pub(super) struct ClosedVaultHold {
    pub(super) vault_dir: PathBuf,
    pub(super) store: PathBuf,
    _lock: Option<VaultLock>,
    _preparing: PreparingGuard,
}

pub(super) fn hold_closed_vault(
    root: &DataFolder,
    vault_id: &str,
    touches: ClosedVaultUse,
) -> Result<ClosedVaultHold> {
    let vault_dir = root.vault_dir(vault_id)?;
    if !vault_dir.host_is_dir() {
        return Err(UprivError::VaultNotFound(vault_dir));
    }
    ensure_vault_session_closed(&vault_dir)?;
    let preparing = PreparingGuard::enter_exclusive(&vault_dir)?;
    let lock = hold_vault(root, vault_id)?;
    if load_vault_settings(&vault_dir)?.deleting.is_some() {
        return Err(UprivError::VaultDeleting);
    }
    super::refuse_newer_vault_files(root, &vault_dir)?;
    if touches == ClosedVaultUse::Store && super::closed_store::change_pending(&vault_dir) {
        return Err(UprivError::PasswordChangeInterrupted);
    }
    Ok(ClosedVaultHold {
        store: vault_dir.join(crate::paths::STORE_DIR_NAME),
        vault_dir,
        _lock: lock,
        _preparing: preparing,
    })
}

/// Read the closed vault while holding its directory lock. Delete and rename
/// take the same lock and re-check the preparing mark, so they cannot wipe or
/// move `store/` under this read.
pub(super) fn with_held_vault<T>(
    hold: &ClosedVaultHold,
    f: impl FnOnce() -> Result<T>,
) -> Result<T> {
    with_vault_dir_lock(&hold.vault_dir, || {
        if !hold.vault_dir.host_is_dir() {
            return Err(UprivError::VaultNotFound(hold.vault_dir.clone()));
        }
        if is_vault_open_at(&hold.vault_dir) || is_vault_closing_at(&hold.vault_dir) {
            return Err(UprivError::VaultMustBeClosed);
        }
        f()
    })
}

fn unlock_closed_store<T>(
    vault_dir: &Path,
    password: &[u8],
    f: impl FnOnce() -> Result<T>,
) -> Result<T> {
    if password.is_empty() {
        return Err(UprivError::WrongPassword);
    }
    with_unlock_lock(|| {
        check_unlock_allowed(vault_dir)?;
        match f() {
            Ok(value) => {
                record_unlock_success(vault_dir);
                Ok(value)
            }
            Err(error) => {
                if crate::session::counts_as_failed_unlock(&error) {
                    let _ = record_unlock_failure(vault_dir);
                }
                Err(error)
            }
        }
    })
}

/// Which backup folders a store zip reads.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BackupScope {
    #[default]
    None,
    InUse,
    All,
    /// Explicit permission to omit unavailable folders after the preview.
    AvailableInUse,
    AvailableAll,
}

/// What a store `.zip` export carries beside the vault's ciphertext, which
/// always carries its settings.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct StoreExportInclude {
    /// The backups that go along, in `upriv-backups/` beside the vault folder.
    pub backups: BackupScope,
}

/// Zip of `store/` plus `README.md` and `vault_settings.toml` (no zip password),
/// written into `dest_dir` as `{display_name}-upriv.zip` by the job `job_id`,
/// in its package (`{display_name}-upriv/{vault_id}/`), with what `include`
/// asks for. This vault must be closed.
pub fn export_store_zip(
    root: &DataFolder,
    vault_id: &str,
    include: StoreExportInclude,
    dest_dir: &Path,
    job_id: &str,
) -> Result<ExportedFile> {
    let written = Job::run(job_id, JobKind::VaultExport, Some(vault_id), |job| {
        let mut unread = Vec::new();
        let plan = export_target(root, vault_id, dest_dir, PackageKind::Store)?;
        let hold = hold_closed_vault(root, vault_id, ClosedVaultUse::Store)?;
        let (_reading, carried) = if include.backups != BackupScope::None {
            let (reading, carried) = super::backup::carry_backups(root, vault_id, include.backups)?;
            (Some(reading), carried)
        } else {
            (None, Vec::new())
        };

        let envelope = StoreEnvelope::export(plan.package.clone());
        let store = store_zip_bytes(&hold.store, &envelope)?;
        plan.target
            .require_room(store.saturating_add(carried_bytes(&carried)?))?;
        let written = plan
            .target
            .write(root, job, UnfinishedWork::VaultExport, |partial, file| {
                with_held_vault(&hold, || {
                    crate::store::ensure_danger_notice(&hold.store)?;
                    let settings = snapshot_settings_bytes(&hold.vault_dir)?;
                    let zip = zip_store_with_settings_to_path(
                        &hold.store,
                        &envelope,
                        &settings,
                        &utc_filename_stamp(),
                        false,
                        &carried,
                        partial,
                        file,
                        &HashSet::new(),
                        job,
                    )?;
                    unread = zip.unread;
                    Ok(zip.size)
                })
            });
        if written.is_ok() {
            note_unread_blobs(&hold.vault_dir, vault_id, unread);
        }
        written
    });
    log_export_numbered(vault_id, "zip", &written);
    written
}

/// Where an export of this vault as `kind` goes in `dest_dir`, and the
/// package it holds, named like that free file name.
struct ExportPlan {
    settings: VaultSettings,
    target: NumberedExportTarget,
    package: Package,
}

fn export_target(
    root: &DataFolder,
    vault_id: &str,
    dest_dir: &Path,
    kind: PackageKind,
) -> Result<ExportPlan> {
    // The id as its folder in `vaults/` has it, which also names the package's vault folder.
    let vault_id = crate::paths::vault_id_component(vault_id)?;
    let vault_dir = root.vault_dir(vault_id)?;
    if !vault_dir.host_is_dir() {
        return Err(UprivError::VaultNotFound(vault_dir));
    }
    let settings = load_vault_settings(&vault_dir)?;
    check_export_folder(root, dest_dir)?;
    let display_name = &settings.vault.display_name;
    let name = NumberedExportName::new(&export_stem(display_name, kind), kind.extension());
    let target = NumberedExportTarget::new(dest_dir, name)?;
    let package = Package::new(&target.stem(), vault_id);
    Ok(ExportPlan {
        settings,
        target,
        package,
    })
}

/// `vault_export_numbered` when the name was taken and the file got a number.
/// How the export ended is the job's own log. No path or name goes to the log.
fn log_export_numbered(vault_id: &str, format: &str, written: &Result<ExportedFile>) {
    let Ok(file) = written else {
        return;
    };
    if file.number <= 1 {
        return;
    }
    let number = file.number.to_string();
    let mut fields = vec![("format", format), ("number", number.as_str())];
    fields.extend(vault_id_log_field(vault_id));
    log_event(LogLevel::Info, "vault_export_numbered", &fields);
}

fn pack_logical_seven_zip(
    source: LogicalSource<'_>,
    index: &VaultIndex,
    archive_password: Option<&[u8]>,
    opts: &VaultSevenZipSection,
    layout: ArchiveLayout<'_>,
    file: crate::host_fs::File,
    job: &Job,
) -> Result<ReadableExport> {
    job.ensure_running()?;
    let plan = plan_seven_zip_pack(
        index,
        opts,
        layout.vault_folder,
        is_reserved_logical,
        PackLimits::current(),
    )?;
    let file = PacedFile::new(file);
    let (file, unreadable) =
        pack_logical_seven_zip_to_writer(file, source, archive_password, opts, layout, &plan, job)?;
    Ok(ReadableExport {
        size: file.into_file().metadata()?.len(),
        unreadable,
    })
}

/// A readable export that could not read some files counts only while the
/// data folder is there: a drive that went away reads the same.
fn still_there(root: &DataFolder, unreadable: &[String]) -> Result<()> {
    if unreadable.is_empty() {
        return Ok(());
    }
    crate::paths::validate_data_folder(root.root())
}

/// Name in the log how many files a readable export kept with zeros. The
/// names go to the person only.
fn log_export_unreadable(vault_id: &str, written: &Result<ExportedFile>) {
    let Ok(file) = written else {
        return;
    };
    if file.unreadable.is_empty() {
        return;
    }
    let count = file.unreadable.len().to_string();
    let mut fields = vec![("count", count.as_str())];
    fields.extend(vault_id_log_field(vault_id));
    log_event(LogLevel::Warn, "vault_export_kept_unreadable", &fields);
}

/// Run `f` on the closed vault, unlocked with `password`: its folder, where its
/// logical files are read from, and their index.
fn with_logical_store<T>(
    root: &DataFolder,
    vault_id: &str,
    password: &[u8],
    f: impl FnOnce(&Path, LogicalSource<'_>, &VaultIndex) -> Result<T>,
) -> Result<T> {
    let hold = hold_closed_vault(root, vault_id, ClosedVaultUse::Store)?;
    with_held_vault(&hold, || {
        let opened = unlock_closed_store(&hold.vault_dir, password, || {
            open_store(&hold.store, password)
        })?;
        if opened.repaired {
            let tree = index_logical_hash(&opened.index, &opened.keys);
            if record_store_hash(&hold.vault_dir, vault_id, Some(tree)).is_err() {
                log_event(LogLevel::Warn, "vault_hash_unrecorded", &[("id", vault_id)]);
            }
        }
        f(
            &hold.vault_dir,
            LogicalSource {
                store_dir: &hold.store,
                keys: &opened.keys,
            },
            &opened.index,
        )
    })
}

/// Logical `.7z` of vault files (never `.enc` blobs), written into `dest_dir`
/// as `{display_name}-sevenzip.7z` by the job `job_id`, in its package
/// (`{display_name}-sevenzip/{vault_id}/`), with `.upriv-meta/` beside the
/// vault folder inside the package folder carrying what `include` asks for.
/// Plaintext stays in RAM; the file is 7-Zip AES ciphertext, encrypted with
/// `archive_password`. With `None` it is **not encrypted**: anyone who gets the
/// file reads the vault, and it is written as [`export_plain_zip`] writes its
/// own. An empty password is refused. This vault must be closed;
/// `vault_password` unlocks `store/` for the read. Every file goes in: one
/// whose data is missing or damaged keeps its readable parts, with zeros for
/// the rest, and is named in [`ExportedFile::unreadable`].
#[allow(clippy::too_many_arguments)]
pub fn export_logical_seven_zip(
    root: &DataFolder,
    vault_id: &str,
    vault_password: &[u8],
    archive_password: Option<&[u8]>,
    options: Option<&VaultSevenZipSection>,
    include: ExportInclude,
    dest_dir: &Path,
    job_id: &str,
) -> Result<ExportedFile> {
    let mut unreadable = Vec::new();
    let written = Job::run(job_id, JobKind::VaultExport, Some(vault_id), |job| {
        archive_password.map(sevenz_password).transpose()?;
        let plan = export_target(root, vault_id, dest_dir, PackageKind::SevenZip)?;
        if archive_password.is_none() {
            super::unfinished::require_plain_export_recovery(dest_dir)?;
        }
        let opts = options.cloned().unwrap_or(plan.settings.seven_zip);
        let package_folder = plan.package.outer().unwrap_or(&plan.package.vault);
        let vault_folder = plan.package.root();
        with_logical_store(
            root,
            vault_id,
            vault_password,
            |vault_dir, source, index| {
                let pack = |_: &Path, file| {
                    let meta_files = meta_folder_files(vault_dir, source, index, include)?;
                    let layout = ArchiveLayout {
                        package_folder,
                        vault_folder: &vault_folder,
                        meta_files: &meta_files,
                    };
                    // A compressed one may come out much smaller.
                    if opts.compression.lzma_preset().is_none() {
                        plan.target
                            .require_room(stored_export_bytes(index, &plan.package))?;
                    }
                    let packed = pack_logical_seven_zip(
                        source,
                        index,
                        archive_password,
                        &opts,
                        layout,
                        file,
                        job,
                    )?;
                    unreadable = packed.unreadable;
                    still_there(root, &unreadable)?;
                    Ok(packed.size)
                };
                if archive_password.is_some() {
                    plan.target
                        .write(root, job, UnfinishedWork::VaultExport, pack)
                } else {
                    write_readable_export(&plan.target, root, job, pack)
                }
            },
        )
    });
    let written = written.map(|file| ExportedFile { unreadable, ..file });
    log_export_numbered(vault_id, "7z", &written);
    log_export_unreadable(vault_id, &written);
    if archive_password.is_none() {
        log_exported_plain_text(vault_id, &written);
    }
    written
}

/// Write an export anyone can read into `target` with `write`. Its partial is
/// removed immediately on picked trees after a stop or failure. Desktop
/// overwrites it in the background ([`wipe_partial_behind`]).
fn write_readable_export(
    target: &NumberedExportTarget,
    root: &DataFolder,
    job: &Job,
    write: impl FnOnce(&Path, crate::host_fs::File) -> Result<u64>,
) -> Result<ExportedFile> {
    target.write_clearing(
        root,
        job,
        UnfinishedWork::PlainExport,
        write,
        |partial, record| {
            if record.plain_tree_export() {
                // The picker grant is still live. Never reopen this path on a later launch.
                return super::partial::discard_partial(partial, PartialWork::VaultExport);
            }
            wipe_partial_behind(root, partial, PartialWork::VaultExport, record);
            false
        },
    )
}

fn log_exported_plain_text(vault_id: &str, written: &Result<ExportedFile>) {
    if written.is_ok() {
        let fields: Vec<_> = vault_id_log_field(vault_id).into_iter().collect();
        log_event(LogLevel::Info, "vault_exported_plain_text", &fields);
    }
}

/// Readable `.zip` of vault files, written into `dest_dir` as
/// `{display_name}-plain-text.zip` by the job `job_id`, in its package
/// (`{display_name}-plain-text/{vault_id}/`), with `.upriv-meta/` beside the
/// vault folder inside the package folder carrying what `include` asks for.
/// **Not encrypted:** anyone who gets the file reads the vault. This vault must
/// be closed; the password unlocks `store/` for the read. A stop or a failure
/// answers at once and overwrites the unfinished file behind it
/// ([`wipe_partial_behind`]). Android picked folders remove the partial before returning.
/// Every file goes in: one whose data is missing or damaged keeps its
/// readable parts, with zeros for the rest, and is named in
/// [`ExportedFile::unreadable`].
pub fn export_plain_zip(
    root: &DataFolder,
    vault_id: &str,
    password: &[u8],
    include: ExportInclude,
    dest_dir: &Path,
    job_id: &str,
) -> Result<ExportedFile> {
    let mut unreadable = Vec::new();
    let written = Job::run(job_id, JobKind::VaultExport, Some(vault_id), |job| {
        let plan = export_target(root, vault_id, dest_dir, PackageKind::PlainText)?;
        super::unfinished::require_plain_export_recovery(dest_dir)?;
        with_logical_store(root, vault_id, password, |vault_dir, source, index| {
            write_readable_export(&plan.target, root, job, |partial, file| {
                let meta_files = meta_folder_files(vault_dir, source, index, include)?;
                plan.target
                    .require_room(stored_export_bytes(index, &plan.package))?;
                let written = write_plain_zip(
                    source,
                    index,
                    &plan.package,
                    &meta_files,
                    partial,
                    file,
                    job,
                )?;
                unreadable = written.unreadable;
                still_there(root, &unreadable)?;
                Ok(written.size)
            })
        })
    });
    let written = written.map(|file| ExportedFile { unreadable, ..file });
    log_export_numbered(vault_id, "plain_zip", &written);
    log_export_unreadable(vault_id, &written);
    log_exported_plain_text(vault_id, &written);
    written
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::UprivError;
    use crate::session::stop_job;
    use crate::settings::VaultSettings;
    use crate::store::SEED_LOGICAL_PATH;
    use crate::test_support::{data_folder_with, test_job_id, write_with_folders, FAST_KDF};
    use crate::vault::create::create_vault;
    use crate::vault::files_zip::import_logical_files_zip;
    use crate::vault::fs::{fs_full_tree, fs_mkdir, fs_write_file};
    use crate::vault::import_probe::{probe_import_zip_bytes, ImportProbeKind};
    use crate::vault::meta_folder::ImportExtras;
    use crate::vault::open_close::{close_vault, open_vault};
    use crate::vault::seven_zip::{import_logical_seven_zip, probe_logical_seven_zip};
    use crate::vault::VaultWelcome;

    const EVERYTHING: ExportInclude = ExportInclude {
        workspace: true,
        settings: true,
    };
    const VAULT_FILES_ONLY: ExportInclude = ExportInclude {
        workspace: false,
        settings: false,
    };
    const KEEP_LAYOUT: ImportExtras<'static> = ImportExtras {
        welcome: None,
        keep_workspace: true,
    };
    const NO_EXTRAS: ImportExtras<'static> = ImportExtras {
        welcome: None,
        keep_workspace: false,
    };
    const LAYOUT: &[u8] = b"{\"format_version\":1,\"open_tabs\":[\"/docs/hi.txt\"]}\n";

    /// The store zip a fresh export job writes.
    fn store_zip(root: &DataFolder, vault_id: &str) -> Result<Vec<u8>> {
        let out = tempfile::tempdir().unwrap();
        let file = export_store_zip(
            root,
            vault_id,
            Default::default(),
            out.path(),
            &test_job_id(),
        )?;
        let bytes = crate::host_fs::read(&file.path).unwrap();
        assert_eq!(file.size as usize, bytes.len());
        Ok(bytes)
    }

    /// The `.7z` a fresh export job writes.
    fn seven_zip(root: &DataFolder, vault_id: &str, password: &[u8]) -> Result<Vec<u8>> {
        let out = tempfile::tempdir().unwrap();
        let file = export_logical_seven_zip(
            root,
            vault_id,
            password,
            Some(password),
            None,
            EVERYTHING,
            out.path(),
            &test_job_id(),
        )?;
        Ok(crate::host_fs::read(&file.path).unwrap())
    }

    /// The plain-text `.zip` a fresh export job writes.
    fn plain_zip(root: &DataFolder, vault_id: &str, include: ExportInclude) -> Result<Vec<u8>> {
        let out = tempfile::tempdir().unwrap();
        let file = export_plain_zip(
            root,
            vault_id,
            b"pass-word-ok",
            include,
            out.path(),
            &test_job_id(),
        )?;
        Ok(crate::host_fs::read(&file.path).unwrap())
    }

    fn notes_root() -> (tempfile::TempDir, DataFolder) {
        let (tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "My notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        (tmp, root)
    }

    fn entry_names(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = crate::host_fs::read_dir(dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    #[test]
    fn the_export_is_named_after_the_vault_in_the_chosen_folder() {
        let (_tmp, root) = notes_root();
        let out = tempfile::tempdir().unwrap();
        let zip = export_store_zip(
            &root,
            "notes",
            Default::default(),
            out.path(),
            &test_job_id(),
        )
        .unwrap();
        assert_eq!(zip.path, out.path().join("My notes-upriv.zip"));
        assert_eq!(zip.number, 1);
        let seven = export_logical_seven_zip(
            &root,
            "notes",
            b"pass-word-ok",
            Some(b"archive-pw-ok"),
            None,
            EVERYTHING,
            out.path(),
            &test_job_id(),
        )
        .unwrap();
        assert_eq!(seven.path, out.path().join("My notes-sevenzip.7z"));
        // An id with spaces around it names the same vault folder.
        let padded = export_store_zip(
            &root,
            " notes ",
            Default::default(),
            out.path(),
            &test_job_id(),
        )
        .unwrap();
        let members = zip_members(&padded.path);
        assert_eq!(
            &members[..2],
            ["My notes-upriv_2/", "My notes-upriv_2/notes/"]
        );
        crate::host_fs::remove_file(&padded.path).unwrap();
        let plain = export_plain_zip(
            &root,
            "notes",
            b"pass-word-ok",
            EVERYTHING,
            out.path(),
            &test_job_id(),
        )
        .unwrap();
        assert_eq!(plain.path, out.path().join("My notes-plain-text.zip"));
        assert_eq!(
            entry_names(out.path()),
            [
                "My notes-plain-text.zip",
                "My notes-sevenzip.7z",
                "My notes-upriv.zip"
            ]
        );
    }

    /// The members of the zip at `path`, in its order.
    fn zip_members(path: &Path) -> Vec<String> {
        let mut archive = zip::ZipArchive::new(crate::host_fs::File::open(path).unwrap()).unwrap();
        (0..archive.len())
            .map(|index| archive.by_index(index).unwrap().name().to_string())
            .collect()
    }

    #[test]
    fn a_taken_name_gets_the_next_free_number_and_nothing_is_replaced() {
        let (_tmp, root) = notes_root();
        let out = tempfile::tempdir().unwrap();
        let older = out.path().join("My notes-upriv.zip");
        crate::host_fs::write(&older, b"older export").unwrap();
        let zip = export_store_zip(
            &root,
            "notes",
            Default::default(),
            out.path(),
            &test_job_id(),
        )
        .unwrap();
        assert_eq!(zip.path, out.path().join("My notes-upriv_2.zip"));
        assert_eq!(zip.number, 2);
        assert_eq!(crate::host_fs::read(&older).unwrap(), b"older export");
        // The outer package folder matches the numbered file name and holds the vault folder.
        let members = zip_members(&zip.path);
        assert_eq!(
            &members[..2],
            ["My notes-upriv_2/", "My notes-upriv_2/notes/"]
        );
        assert!(members.contains(&"My notes-upriv_2/notes/store/header/vault.header".into()));

        // A .7z still being written under the name holds it too.
        let writing = out.path().join("My notes-sevenzip.7z.upriv-part");
        crate::host_fs::write(&writing, b"another export").unwrap();
        let seven = export_logical_seven_zip(
            &root,
            "notes",
            b"pass-word-ok",
            Some(b"archive-pw-ok"),
            None,
            EVERYTHING,
            out.path(),
            &test_job_id(),
        )
        .unwrap();
        assert_eq!(seven.path, out.path().join("My notes-sevenzip_2.7z"));
        assert_eq!(crate::host_fs::read(&writing).unwrap(), b"another export");
        assert_eq!(
            entry_names(out.path()),
            [
                "My notes-sevenzip.7z.upriv-part",
                "My notes-sevenzip_2.7z",
                "My notes-upriv.zip",
                "My notes-upriv_2.zip"
            ]
        );
    }

    #[test]
    fn an_export_cannot_go_inside_a_upriv_folder() {
        let (_tmp, root) = notes_root();
        let inside = root.root().join(".upriv/other");
        crate::host_fs::create_dir_all(&inside).unwrap();
        assert!(matches!(
            export_store_zip(&root, "notes", Default::default(), &inside, &test_job_id()),
            Err(UprivError::ExportDestinationReserved(_))
        ));
        assert!(entry_names(&inside).is_empty());
    }

    #[test]
    fn a_failed_export_leaves_no_file() {
        let (_tmp, root) = notes_root();
        let out = tempfile::tempdir().unwrap();
        assert!(matches!(
            export_logical_seven_zip(
                &root,
                "notes",
                b"wrong",
                Some(b"archive-pw-ok"),
                None,
                EVERYTHING,
                out.path(),
                &test_job_id()
            ),
            Err(UprivError::WrongPassword)
        ));
        crate::vault::wait_for_partials();
        assert!(entry_names(out.path()).is_empty());
    }

    fn assert_same_store_payload(left: &[u8], right: &[u8]) {
        let left = zip_bodies(left);
        let right = zip_bodies(right);
        assert_eq!(left.len(), right.len());
        for ((left_name, left_body), (right_name, right_body)) in left.iter().zip(right.iter()) {
            assert_eq!(left_name, right_name);
            if left_name == super::super::carried_settings::ZIP_README_ENTRY {
                assert!(left_body.windows(9).any(|window| window == b"Created: "));
                assert!(right_body.windows(9).any(|window| window == b"Created: "));
            } else {
                assert_eq!(left_body, right_body);
            }
        }
    }

    /// The package an export zip holds.
    fn zip_package(bytes: &[u8]) -> Package {
        let archive = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
        Package::find_two_folder_in_zip(archive.file_names())
            .expect("an export holds its two-folder package")
    }

    /// Each entry of an export zip's vault folder and its bytes, named as a
    /// path under that folder (a folder ends with `/`).
    fn zip_bodies(bytes: &[u8]) -> Vec<(String, Vec<u8>)> {
        zip_bodies_in(bytes, Package::inside)
    }

    /// Each file of the `.upriv-meta/` beside an export zip's vault folder
    /// and its bytes, named as a path under that folder.
    fn meta_bodies(bytes: &[u8]) -> Vec<(String, Vec<u8>)> {
        zip_bodies_in(bytes, Package::meta)
    }

    fn meta_names(bytes: &[u8]) -> Vec<String> {
        let mut names: Vec<String> = meta_bodies(bytes).into_iter().map(|(n, _)| n).collect();
        names.sort();
        names
    }

    fn zip_bodies_in(
        bytes: &[u8],
        place: for<'a> fn(&Package, &'a str) -> Option<&'a str>,
    ) -> Vec<(String, Vec<u8>)> {
        let package = zip_package(bytes);
        let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
        let mut entries = Vec::new();
        for index in 0..archive.len() {
            let mut file = archive.by_index(index).unwrap();
            let Some(rest) = place(&package, file.name()) else {
                continue;
            };
            let name = if file.is_dir() {
                format!("{rest}/")
            } else {
                rest.to_string()
            };
            let mut body = Vec::new();
            if !file.is_dir() {
                std::io::Read::read_to_end(&mut file, &mut body).unwrap();
            }
            entries.push((name, body));
        }
        entries
    }

    fn sample_settings(id: &str, name: &str) -> VaultSettings {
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

    #[test]
    fn zip_export_contains_ciphertext_not_plaintext() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        fs_write_file(&root, "notes", "/secret.txt", b"plain-secret").unwrap();
        close_vault(&root, "notes").unwrap();
        let zip = store_zip(&root, "notes").unwrap();
        assert_eq!(&zip[..2], b"PK");
        let as_text = String::from_utf8_lossy(&zip);
        assert!(!as_text.contains("plain-secret"));
    }

    #[test]
    fn zip_export_keeps_the_store_danger_notice() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let notice = root
            .vault_dir("notes")
            .unwrap()
            .join(crate::paths::STORE_DIR_NAME)
            .join(crate::store::STORE_DANGER_FILE_NAME);
        let bytes = crate::host_fs::read(&notice).unwrap();
        crate::host_fs::remove_file(&notice).unwrap();
        let zip = store_zip(&root, "notes").unwrap();
        assert_eq!(crate::host_fs::read(&notice).unwrap(), bytes);
        let name = format!(
            "{}/{}",
            crate::paths::STORE_DIR_NAME,
            crate::store::STORE_DANGER_FILE_NAME
        );
        let packed = zip_bodies(&zip)
            .into_iter()
            .find(|(entry, _)| entry == &name)
            .expect("danger notice in the export zip");
        assert_eq!(packed.1, bytes);
    }

    #[test]
    fn zip_export_carries_the_vault_settings() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let bytes = store_zip(&root, "notes").unwrap();
        let on_disk = store_zip(&root, "notes").unwrap();
        assert_same_store_payload(&bytes, &on_disk);
        // The export's vault folder names the vault.
        let carried = probe_import_zip_bytes(&bytes).unwrap();
        assert_eq!(carried.vault_name.as_deref(), Some("Notes"));
        let parsed = carried.settings.read().expect("vault_settings.toml");
        assert_eq!(parsed.settings.vault.display_name, "Notes");
        assert_eq!(parsed.kdf, Some(FAST_KDF));
        let readme = super::super::zip_io::read_store_zip_entry(
            std::io::Cursor::new(on_disk),
            super::super::carried_settings::ZIP_README_ENTRY,
        )
        .unwrap()
        .expect("README.md");
        let readme = String::from_utf8(readme).unwrap();
        assert!(readme.contains("Created: "));
        assert!(readme.contains('Z'));
    }

    #[test]
    fn wrong_seven_zip_passwords_count_toward_the_unlock_limit() {
        let (_tmp, root) = notes_root();
        let notes = root.vault_dir("notes").unwrap();
        crate::session::clear_throttle_key_for_tests(&notes);
        let out = tempfile::tempdir().unwrap();
        let export = |password: &[u8]| {
            export_logical_seven_zip(
                &root,
                "notes",
                password,
                Some(b"archive-pw-ok"),
                None,
                EVERYTHING,
                out.path(),
                &test_job_id(),
            )
        };
        // Four failures already counted; the export's own wrong password is
        // the fifth, so the block that follows comes from it. Few real unlocks
        // keep the five inside the limit's window under a busy test run.
        for _ in 0..4 {
            crate::session::record_unlock_failure(&notes).unwrap();
        }
        assert!(matches!(
            export(b"not-the-password"),
            Err(UprivError::WrongPassword)
        ));
        assert!(matches!(
            export(b"pass-word-ok"),
            Err(UprivError::VaultUnlockBlocked { .. })
        ));
        crate::vault::wait_for_partials();
        assert!(entry_names(out.path()).is_empty());
        crate::session::clear_throttle_key_for_tests(&notes);
        export(b"pass-word-ok").unwrap();
    }

    #[test]
    fn seven_zip_export_rejects_empty_password() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let err = seven_zip(&root, "notes", b"").unwrap_err();
        assert!(matches!(err, UprivError::WrongPassword));
    }

    #[test]
    fn seven_zip_export_available_in_process() {
        assert!(crate::seven_zip_export_available());
    }

    #[test]
    fn seven_zip_export_round_trip_hides_seed() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        write_with_folders(&root, "notes", "/docs/hi.txt", b"hello-export");
        fs_write_file(&root, "notes", "/vault_settings.toml", b"user-settings").unwrap();
        fs_write_file(
            &root,
            "notes",
            "/.upriv-workspace.json",
            b"{\"format_version\":1}\n",
        )
        .unwrap();
        close_vault(&root, "notes").unwrap();
        let bytes = seven_zip(&root, "notes", b"pass-word-ok").expect("in-RAM .7z export");
        assert_eq!(&bytes[..2], b"7z");
        let name_utf16: Vec<u8> = "docs/hi.txt"
            .encode_utf16()
            .flat_map(|unit| unit.to_le_bytes())
            .collect();
        assert!(
            !bytes
                .windows(name_utf16.len())
                .any(|window| window == name_utf16.as_slice()),
            "encrypted header must not leak member names"
        );
        probe_logical_seven_zip(&root, &bytes, b"pass-word-ok", &test_job_id())
            .expect("in-process .7z probe");
        assert!(matches!(
            probe_logical_seven_zip(&root, &bytes, b"not-the-password", &test_job_id()),
            Err(UprivError::WrongPassword)
        ));
        let imported = import_logical_seven_zip(
            &root,
            sample_settings("notes-7z", "Notes 7z"),
            b"pass-word-ok",
            FAST_KDF,
            &bytes,
            b"pass-word-ok",
            NO_EXTRAS,
            &test_job_id(),
        )
        .unwrap()
        .id;
        open_vault(&root, &imported, b"pass-word-ok").unwrap();
        let listed = crate::vault::fs::fs_full_tree(&root, &imported).unwrap();
        let json = serde_json::to_string(&listed).unwrap();
        assert!(json.contains("hi.txt"), "{json}");
        assert!(!json.contains(SEED_LOGICAL_PATH), "{json}");
        assert!(!json.contains("Notes/files"), "{json}");
        let body = crate::vault::fs::fs_read_file(&root, &imported, "/docs/hi.txt").unwrap();
        assert_eq!(body, b"hello-export");
        let named =
            crate::vault::fs::fs_read_file(&root, &imported, "/vault_settings.toml").unwrap();
        assert_eq!(named, b"user-settings");
        let workspace =
            crate::vault::fs::fs_read_file(&root, &imported, "/.upriv-workspace.json").unwrap();
        assert!(workspace.is_empty());
        close_vault(&root, &imported).unwrap();
    }

    #[test]
    fn seven_zip_clean_vault_imports_with_no_folders() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let bytes = seven_zip(&root, "notes", b"pass-word-ok").unwrap();
        let imported = import_logical_seven_zip(
            &root,
            sample_settings("notes-7z", "Notes 7z"),
            b"pass-word-ok",
            FAST_KDF,
            &bytes,
            b"pass-word-ok",
            NO_EXTRAS,
            &test_job_id(),
        )
        .unwrap()
        .id;
        open_vault(&root, &imported, b"pass-word-ok").unwrap();
        let listed = fs_full_tree(&root, &imported).unwrap();
        assert!(listed.children.unwrap().is_empty());
        close_vault(&root, &imported).unwrap();
    }

    #[test]
    fn seven_zip_reimport_keeps_one_readme() {
        let (_tmp, root) = data_folder_with(&[]);
        let first = VaultWelcome {
            readme: "# First note\n",
            workspace: "{\"format_version\":1}\n",
        };
        crate::vault::create::create_vault_with_welcome(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
            Some(first),
            crate::vault::create::NewVault::Complete,
        )
        .unwrap();
        let bytes = seven_zip(&root, "notes", b"pass-word-ok").unwrap();
        let second = VaultWelcome {
            readme: "# Second note\n",
            workspace: "{\"format_version\":1,\"open_tabs\":[\"/README.md\"]}\n",
        };
        let imported = import_logical_seven_zip(
            &root,
            sample_settings("notes-7z", "Notes 7z"),
            b"pass-word-ok",
            FAST_KDF,
            &bytes,
            b"pass-word-ok",
            ImportExtras {
                welcome: Some(second),
                keep_workspace: false,
            },
            &test_job_id(),
        )
        .unwrap()
        .id;
        open_vault(&root, &imported, b"pass-word-ok").unwrap();
        let names: Vec<String> = fs_full_tree(&root, &imported)
            .unwrap()
            .children
            .unwrap_or_default()
            .into_iter()
            .map(|child| child.name)
            .collect();
        assert_eq!(names, vec!["README.md".to_string()]);
        let readme = crate::vault::fs::fs_read_file(&root, &imported, "/README.md").unwrap();
        assert_eq!(readme, b"# First note\n");
        let layout =
            crate::vault::fs::fs_read_file(&root, &imported, "/.upriv-workspace.json").unwrap();
        assert_ne!(layout, second.workspace.as_bytes());
        close_vault(&root, &imported).unwrap();
    }

    #[test]
    fn seven_zip_round_trip_keeps_empty_folders() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        fs_mkdir(&root, "notes", "/empty").unwrap();
        fs_mkdir(&root, "notes", "/only").unwrap();
        fs_mkdir(&root, "notes", "/only/inner").unwrap();
        fs_mkdir(&root, "notes", "/docs").unwrap();
        fs_mkdir(&root, "notes", "/docs/blank").unwrap();
        fs_write_file(&root, "notes", "/docs/hi.txt", b"hello-export").unwrap();
        close_vault(&root, "notes").unwrap();
        let bytes = seven_zip(&root, "notes", b"pass-word-ok").unwrap();
        let imported = import_logical_seven_zip(
            &root,
            sample_settings("notes-7z", "Notes 7z"),
            b"pass-word-ok",
            FAST_KDF,
            &bytes,
            b"pass-word-ok",
            NO_EXTRAS,
            &test_job_id(),
        )
        .unwrap()
        .id;
        open_vault(&root, &imported, b"pass-word-ok").unwrap();
        let json = serde_json::to_string(&fs_full_tree(&root, &imported).unwrap()).unwrap();
        for name in ["empty", "only", "inner", "blank", "hi.txt"] {
            assert!(json.contains(name), "{json}");
        }
        close_vault(&root, &imported).unwrap();
    }

    /// A closed vault `notes` ("My notes") with a file, an empty folder, and a layout.
    fn vault_with_a_layout() -> (tempfile::TempDir, DataFolder) {
        let (tmp, root) = notes_root();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        write_with_folders(&root, "notes", "/docs/hi.txt", b"hello-export");
        fs_mkdir(&root, "notes", "/empty").unwrap();
        fs_write_file(&root, "notes", "/.upriv-workspace.json", LAYOUT).unwrap();
        close_vault(&root, "notes").unwrap();
        (tmp, root)
    }

    fn zip_names(bytes: &[u8]) -> Vec<String> {
        let mut names: Vec<String> = zip_bodies(bytes).into_iter().map(|(n, _)| n).collect();
        names.sort();
        names
    }

    /// Top-level names the file manager shows in an open vault.
    fn root_names(root: &DataFolder, id: &str) -> Vec<String> {
        let mut names: Vec<String> = fs_full_tree(root, id)
            .unwrap()
            .children
            .unwrap_or_default()
            .into_iter()
            .map(|child| child.name)
            .collect();
        names.sort();
        names
    }

    fn read_layout(root: &DataFolder, id: &str) -> Vec<u8> {
        crate::vault::fs::fs_read_file(root, id, "/.upriv-workspace.json").unwrap()
    }

    #[test]
    fn a_plain_text_zip_is_one_folder_of_readable_files() {
        let (_tmp, root) = vault_with_a_layout();
        let zip = plain_zip(&root, "notes", EVERYTHING).unwrap();
        assert_eq!(
            zip_package(&zip),
            Package::new("My notes-plain-text", "notes")
        );
        // The vault folder holds the vault's files; what the export carries
        // about the vault sits beside it inside the package folder.
        assert_eq!(zip_names(&zip), ["docs/", "docs/hi.txt", "empty/"]);
        assert_eq!(
            meta_names(&zip),
            [
                ".upriv-workspace.json",
                "README.md",
                "export.json",
                "vault_settings.toml"
            ]
        );
        let names: Vec<String> = zip::ZipArchive::new(std::io::Cursor::new(zip.as_slice()))
            .unwrap()
            .file_names()
            .map(str::to_string)
            .collect();
        assert!(names.contains(&"My notes-plain-text/.upriv-meta/vault_settings.toml".to_string()));
        let bodies = zip_bodies(&zip);
        let meta_files = meta_bodies(&zip);
        let body = |name: &str| {
            let found = bodies
                .iter()
                .chain(&meta_files)
                .find(|(entry, _)| entry == name);
            found.expect("entry").1.clone()
        };
        assert_eq!(body("docs/hi.txt"), b"hello-export");
        assert_eq!(body(".upriv-workspace.json"), LAYOUT);
        let settings = body("vault_settings.toml");
        let parsed =
            crate::vault::carried_settings::parse_carried_vault_settings(&settings).unwrap();
        assert_eq!(parsed.settings.vault.display_name, "My notes");
        let effort = body("export.json");
        assert_eq!(
            crate::vault::meta_folder::read_carried_effort(&mut effort.as_slice()).unwrap(),
            Some(FAST_KDF)
        );
        let probed = probe_import_zip_bytes(&zip).unwrap();
        assert_eq!(
            probed.settings.read().and_then(|settings| settings.kdf),
            Some(FAST_KDF)
        );
    }

    #[test]
    fn with_the_toggles_off_an_export_holds_only_the_vault_files() {
        let (_tmp, root) = vault_with_a_layout();
        let bare = plain_zip(&root, "notes", VAULT_FILES_ONLY).unwrap();
        assert_eq!(zip_names(&bare), ["docs/", "docs/hi.txt", "empty/"]);
        assert!(meta_names(&bare).is_empty());
        let only_settings = ExportInclude {
            workspace: false,
            settings: true,
        };
        let zip = plain_zip(&root, "notes", only_settings).unwrap();
        assert_eq!(zip_names(&zip), ["docs/", "docs/hi.txt", "empty/"]);
        assert_eq!(
            meta_names(&zip),
            ["README.md", "export.json", "vault_settings.toml"]
        );
    }

    #[test]
    fn individual_exports_omit_folder_lists() {
        let (_tmp, root) = notes_root();
        let vault_dir = root.vault_dir("notes").unwrap();
        let mut settings = crate::settings::load_vault_settings(&vault_dir).unwrap();
        crate::test_support::backup_rows(&mut settings, &[Path::new("/media/usb/upriv")]);
        crate::settings::save_vault_settings(&vault_dir, &settings).unwrap();
        let store_lists = || {
            let out = tempfile::tempdir().unwrap();
            let file = export_store_zip(
                &root,
                "notes",
                StoreExportInclude::default(),
                out.path(),
                &test_job_id(),
            )
            .unwrap();
            let bytes = crate::host_fs::read(&file.path).unwrap();
            probe_import_zip_bytes(&bytes)
                .unwrap()
                .settings
                .read()
                .unwrap()
                .settings
                .backup
                .devices
                .clone()
        };
        assert!(store_lists().is_empty());

        let plain_lists = |include: ExportInclude| {
            let zip = plain_zip(&root, "notes", include).unwrap();
            meta_bodies(&zip)
                .into_iter()
                .find(|(name, _)| name == "vault_settings.toml")
                .map(|(_, body)| {
                    super::super::carried_settings::parse_carried_vault_settings(&body)
                        .unwrap()
                        .settings
                        .backup
                        .devices
                })
        };
        let with = |settings| ExportInclude {
            workspace: false,
            settings,
        };
        assert!(plain_lists(with(true)).unwrap().is_empty());
        assert_eq!(plain_lists(with(false)), None);
    }
    #[test]
    fn a_vault_with_no_layout_exports_no_layout_file() {
        let (_tmp, root) = notes_root();
        let only_layout = ExportInclude {
            workspace: true,
            settings: false,
        };
        // An empty vault is its package's two folders.
        let zip = plain_zip(&root, "notes", only_layout).unwrap();
        assert_eq!(zip_names(&zip), Vec::<String>::new());
        assert_eq!(
            zip_package(&zip),
            Package::new("My notes-plain-text", "notes")
        );
    }

    #[test]
    fn a_plain_text_zip_is_named_after_the_vault_and_never_replaces_a_file() {
        let (_tmp, root) = notes_root();
        let out = tempfile::tempdir().unwrap();
        let export = || {
            export_plain_zip(
                &root,
                "notes",
                b"pass-word-ok",
                EVERYTHING,
                out.path(),
                &test_job_id(),
            )
            .unwrap()
        };
        let first = export();
        assert_eq!(first.path, out.path().join("My notes-plain-text.zip"));
        let second = export();
        assert_eq!(second.path, out.path().join("My notes-plain-text_2.zip"));
        let package = zip_package(&crate::host_fs::read(&second.path).unwrap());
        assert_eq!(package, Package::new("My notes-plain-text_2", "notes"));
        // The encrypted export has a name of its own.
        let encrypted = export_store_zip(
            &root,
            "notes",
            Default::default(),
            out.path(),
            &test_job_id(),
        )
        .unwrap();
        assert_eq!(encrypted.path, out.path().join("My notes-upriv.zip"));
    }

    /// Export `notes` as a `.7z` with no password, unlocked with `password`.
    fn open_seven_zip(
        root: &DataFolder,
        password: &[u8],
        dest_dir: &Path,
        job_id: &str,
    ) -> Result<ExportedFile> {
        export_logical_seven_zip(
            root, "notes", password, None, None, EVERYTHING, dest_dir, job_id,
        )
    }

    #[cfg(unix)]
    #[test]
    fn only_the_owner_can_read_an_export_with_no_encryption() {
        use std::os::unix::fs::PermissionsExt;
        let (_tmp, root) = notes_root();
        let out = tempfile::tempdir().unwrap();
        let zip = export_plain_zip(
            &root,
            "notes",
            b"pass-word-ok",
            EVERYTHING,
            out.path(),
            &test_job_id(),
        )
        .unwrap();
        let seven = open_seven_zip(&root, b"pass-word-ok", out.path(), &test_job_id()).unwrap();
        for file in [zip, seven] {
            let mode = std::fs::metadata(&file.path).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600, "{}", file.path.display());
        }
    }

    #[test]
    fn a_seven_zip_with_no_password_comes_back_whole() {
        let (_tmp, root) = vault_with_a_layout();
        let out = tempfile::tempdir().unwrap();
        let file = open_seven_zip(&root, b"pass-word-ok", out.path(), &test_job_id()).unwrap();
        assert_eq!(file.path, out.path().join("My notes-sevenzip.7z"));
        assert!(crate::runtime_state::load_runtime_state(&root)
            .unwrap()
            .unfinished_files
            .is_empty());
        let bytes = crate::host_fs::read(&file.path).unwrap();
        assert_eq!(file.size as usize, bytes.len());
        // Another app reads it with no password.
        let mut reader = sevenz_rust2::ArchiveReader::new(
            std::io::Cursor::new(&bytes),
            sevenz_rust2::Password::empty(),
        )
        .unwrap();
        assert_eq!(
            reader
                .read_file("My notes-sevenzip/notes/docs/hi.txt")
                .unwrap(),
            b"hello-export"
        );
        let id = import_logical_seven_zip(
            &root,
            sample_settings("copy", "Copy"),
            b"new-vault-pass",
            FAST_KDF,
            &bytes,
            b"",
            KEEP_LAYOUT,
            &test_job_id(),
        )
        .unwrap()
        .id;
        open_vault(&root, &id, b"new-vault-pass").unwrap();
        assert_eq!(root_names(&root, &id), ["docs", "empty"]);
        assert_eq!(read_layout(&root, &id), LAYOUT);
        close_vault(&root, &id).unwrap();
    }

    #[test]
    fn a_seven_zip_with_no_password_still_needs_the_vault_password() {
        let (_tmp, root) = notes_root();
        let out = tempfile::tempdir().unwrap();
        for password in [b"".as_slice(), b"not-the-password"] {
            assert!(matches!(
                open_seven_zip(&root, password, out.path(), &test_job_id()),
                Err(UprivError::WrongPassword)
            ));
        }
        // An empty password is a missing one, never a file with none.
        assert!(matches!(
            export_logical_seven_zip(
                &root,
                "notes",
                b"pass-word-ok",
                Some(b""),
                None,
                EVERYTHING,
                out.path(),
                &test_job_id(),
            ),
            Err(UprivError::WrongPassword)
        ));
        assert!(entry_names(out.path()).is_empty());
    }

    #[test]
    fn exports_with_no_encryption_use_a_folder_picked_on_a_phone() {
        let (_tmp, root) = notes_root();
        let tree = crate::host_fs::test_bridge::TreeMounted::new(
            "content://com.android.externalstorage.documents/tree/primary%3AReadable",
        );
        open_seven_zip(&root, b"pass-word-ok", &tree.root, &test_job_id()).unwrap();
        export_plain_zip(
            &root,
            "notes",
            b"pass-word-ok",
            EVERYTHING,
            &tree.root,
            &test_job_id(),
        )
        .unwrap();
        assert_eq!(tree.names().len(), 2);
        assert!(tree.names().iter().any(|name| name.ends_with(".zip")));
        assert!(tree.names().iter().any(|name| name.ends_with(".7z")));
    }

    #[test]
    fn picked_plain_export_cleans_on_stop_and_reports_lost_ownership() {
        let (_tmp, root) = notes_root();
        let tree = crate::host_fs::test_bridge::TreeMounted::new(
            "content://com.android.externalstorage.documents/tree/primary%3APlainStop",
        );
        for replace in [false, true] {
            let id = test_job_id();
            let target = export_target(&root, "notes", &tree.root, PackageKind::PlainText).unwrap();
            let result = Job::run(&id, JobKind::VaultExport, Some("notes"), |job| {
                write_readable_export(&target.target, &root, job, |partial, mut file| {
                    std::io::Write::write_all(&mut file, b"partial")?;
                    assert!(crate::runtime_state::unfinished_files_here(&root)?.is_empty());
                    if replace {
                        let path = tree.dir.path().join(partial.file_name().unwrap());
                        std::fs::rename(&path, tree.dir.path().join("moved"))?;
                        std::fs::write(path, b"other")?;
                    }
                    crate::session::stop_job(&id)?;
                    Err(UprivError::JobStopped)
                })
            });
            if replace {
                assert!(
                    matches!(result, Err(UprivError::PlainExportCleanupFailed)),
                    "{result:?}"
                );
                assert_eq!(tree.names().len(), 2);
            } else {
                assert!(matches!(result, Err(UprivError::JobStopped)));
                assert!(tree.names().is_empty());
            }
        }
    }

    /// The files Upriv keeps are owner-only; an export the person takes
    /// out has the mode the system gives a new file there.
    #[cfg(unix)]
    #[test]
    fn kept_files_are_owner_only_and_exports_take_the_system_mode() {
        use std::os::unix::fs::PermissionsExt;
        let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
        let (_tmp, root) = vault_with_a_layout();
        let backup = crate::vault::save_backup_now(&root, "notes", &test_job_id()).unwrap();
        let blob = walkdir_files(&root.vault_store_dir("notes").unwrap().join("data"))
            .into_iter()
            .next()
            .expect("a blob");
        for kept in [root.app_settings_path(), blob, backup.entry.path] {
            assert_eq!(mode(&kept), 0o600, "{}", kept.display());
        }

        let out = tempfile::tempdir().unwrap();
        let system = out.path().join("made-by-the-system");
        std::fs::File::create(&system).unwrap();
        let store = export_store_zip(
            &root,
            "notes",
            Default::default(),
            out.path(),
            &test_job_id(),
        )
        .unwrap();
        let seven = export_logical_seven_zip(
            &root,
            "notes",
            b"pass-word-ok",
            Some(b"pass-word-ok"),
            None,
            EVERYTHING,
            out.path(),
            &test_job_id(),
        )
        .unwrap();
        for export in [store.path, seven.path] {
            assert_eq!(mode(&export), mode(&system), "{}", export.display());
        }
    }

    /// Every regular file under `dir`, at any depth.
    #[cfg(unix)]
    fn walkdir_files(dir: &Path) -> Vec<PathBuf> {
        let mut files = Vec::new();
        for entry in std::fs::read_dir(dir).unwrap().flatten() {
            let path = entry.path();
            if path.is_dir() {
                files.extend(walkdir_files(&path));
            } else {
                files.push(path);
            }
        }
        files
    }

    #[test]
    fn a_plain_text_export_needs_the_vault_password_and_writes_nothing_without_it() {
        let (_tmp, root) = notes_root();
        let notes = root.vault_dir("notes").unwrap();
        crate::session::clear_throttle_key_for_tests(&notes);
        let out = tempfile::tempdir().unwrap();
        let export = |password: &[u8]| {
            export_plain_zip(
                &root,
                "notes",
                password,
                EVERYTHING,
                out.path(),
                &test_job_id(),
            )
        };
        assert!(matches!(export(b""), Err(UprivError::WrongPassword)));
        // Four failures already counted; the export's own wrong password is
        // the fifth, so the block that follows comes from it. Few real unlocks
        // keep the five inside the limit's window under a busy test run.
        for _ in 0..4 {
            crate::session::record_unlock_failure(&notes).unwrap();
        }
        assert!(matches!(
            export(b"not-the-password"),
            Err(UprivError::WrongPassword)
        ));
        assert!(matches!(
            export(b"pass-word-ok"),
            Err(UprivError::VaultUnlockBlocked { .. })
        ));
        assert!(entry_names(out.path()).is_empty());
        let state = crate::runtime_state::load_runtime_state(&root).unwrap();
        assert!(state.unfinished_files.is_empty());
        crate::session::clear_throttle_key_for_tests(&notes);
    }

    /// Write `/a.txt` and `/b.txt` into the closed vault `notes`, and return
    /// the blob of `b.txt`.
    fn two_files(root: &DataFolder) -> PathBuf {
        open_vault(root, "notes", b"pass-word-ok").unwrap();
        fs_write_file(root, "notes", "/a.txt", b"written first").unwrap();
        fs_write_file(root, "notes", "/b.txt", b"second file").unwrap();
        let blob =
            crate::session::with_open_session(&root.vault_dir("notes").unwrap(), |session| {
                let (file_id, _, _) = session
                    .index
                    .find("b.txt")
                    .and_then(|node| node.as_file())
                    .expect("b.txt");
                crate::store::blob_path(root.vault_store_dir("notes").unwrap(), file_id)
            })
            .unwrap();
        close_vault(root, "notes").unwrap();
        blob
    }

    /// What the room check asks for holds the file an export with no
    /// compression writes, long names and empty folders included.
    #[test]
    fn an_uncompressed_export_fits_in_the_room_it_asks_for() {
        let (_tmp, root) = notes_root();
        two_files(&root);
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        for at in 0..40 {
            let folder = format!("/{at:02}-{}", "n".repeat(200));
            crate::vault::fs_mkdir(&root, "notes", &folder).unwrap();
            fs_write_file(&root, "notes", &format!("{folder}/x"), b"x").unwrap();
        }
        let index = crate::session::with_open_session(&root.vault_dir("notes").unwrap(), |open| {
            Ok(open.index.clone())
        })
        .unwrap();
        close_vault(&root, "notes").unwrap();
        // Without the slack, which would hide a missing entry.
        let room = |package: &str| {
            stored_export_bytes(&index, &Package::new(package, "notes"))
                - crate::vault::zip_io::ZIP_SLACK
        };
        let zip = plain_zip(&root, "notes", VAULT_FILES_ONLY).unwrap();
        // The package's own folders and the end record are the slack's.
        assert!(zip.len() as u64 <= room("Notes-plain-text") + 1024);
        let packed = seven_zip(&root, "notes", b"pass-word-ok").unwrap();
        assert!(packed.len() as u64 <= room("Notes-sevenzip") + 1024);
    }

    #[test]
    fn a_plain_text_export_keeps_a_damaged_file_with_zeros_and_names_it() {
        let (_tmp, root) = notes_root();
        let blob = two_files(&root);
        let mut bytes = crate::host_fs::read(&blob).unwrap();
        // Past the key copy and the nonce, inside the blob's one chunk.
        bytes[crate::store::KEY_COPY_LEN as usize + 30] ^= 0x01;
        crate::host_fs::write(&blob, &bytes).unwrap();

        let out = tempfile::tempdir().unwrap();
        let file = export_plain_zip(
            &root,
            "notes",
            b"pass-word-ok",
            VAULT_FILES_ONLY,
            out.path(),
            &test_job_id(),
        )
        .unwrap();
        assert_eq!(file.unreadable, ["b.txt"]);
        let bodies = zip_bodies(&crate::host_fs::read(&file.path).unwrap());
        let body = |name: &str| {
            bodies
                .iter()
                .find(|(entry, _)| entry == name)
                .map(|(_, body)| body.clone())
                .unwrap()
        };
        assert_eq!(body("a.txt"), b"written first");
        assert_eq!(body("b.txt"), vec![0u8; b"second file".len()]);
    }

    #[test]
    fn a_plain_text_export_that_fails_leaves_no_file_and_no_record() {
        let (_tmp, root) = notes_root();
        two_files(&root);
        // An index entry whose blob id is not a UUID cannot be served at all,
        // so the export fails after it has started writing.
        let store = root.vault_store_dir("notes").unwrap();
        let opened = crate::store::open_store(&store, b"pass-word-ok").unwrap();
        let mut index = opened.index.clone();
        let node = index.find("b.txt").unwrap().clone();
        let (_, size, _) = node.as_file().unwrap();
        let broken = crate::store::VaultNode::file(
            "b.txt",
            "not-a-uuid".into(),
            size,
            node.chunks().unwrap(),
        );
        index.put(broken);
        let sealed = crate::store::sealed_index_bytes(&opened.keys, &index).unwrap();
        let index_dir = store.join(crate::store::INDEX_DIR_NAME);
        crate::host_fs::write(index_dir.join(crate::store::INDEX_FILE_NAME), &sealed).unwrap();
        crate::host_fs::write(index_dir.join(crate::store::INDEX_COPY_FILE_NAME), &sealed).unwrap();

        let out = tempfile::tempdir().unwrap();
        assert!(export_plain_zip(
            &root,
            "notes",
            b"pass-word-ok",
            EVERYTHING,
            out.path(),
            &test_job_id(),
        )
        .is_err());
        // The failure answered at once; the wipe behind it finishes the job.
        crate::vault::wait_for_partials();
        assert!(entry_names(out.path()).is_empty());
        let state = crate::runtime_state::load_runtime_state(&root).unwrap();
        assert!(state.unfinished_files.is_empty());
    }

    #[test]
    fn a_stopped_plain_text_export_writes_nothing_and_frees_the_vault() {
        let (_tmp, root) = notes_root();
        let out = tempfile::tempdir().unwrap();
        let job = test_job_id();
        stop_job(&job).unwrap();
        assert!(matches!(
            export_plain_zip(
                &root,
                "notes",
                b"pass-word-ok",
                EVERYTHING,
                out.path(),
                &job
            ),
            Err(UprivError::JobStopped)
        ));
        assert!(entry_names(out.path()).is_empty());
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        close_vault(&root, "notes").unwrap();
    }

    /// A vault with `files` files of `size` bytes no coder can shrink.
    fn vault_of_noise(files: usize, size: usize) -> (tempfile::TempDir, DataFolder) {
        let (tmp, root) = notes_root();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        let mut state: u64 = 0x2545_f491_4f6c_dd1d;
        for file in 0..files {
            let body: Vec<u8> = (0..size)
                .map(|_| {
                    state ^= state << 13;
                    state ^= state >> 7;
                    state ^= state << 17;
                    state as u8
                })
                .collect();
            fs_write_file(&root, "notes", &format!("/noise-{file}.bin"), &body).unwrap();
        }
        close_vault(&root, "notes").unwrap();
        (tmp, root)
    }

    /// A drive with no room for the file is found before its first byte, and
    /// a compressed `.7z`, which may come out smaller, is still tried.
    #[test]
    fn an_export_the_drive_has_no_room_for_is_refused_before_its_first_byte() {
        use std::sync::atomic::Ordering;

        let (_tmp, root) = vault_of_noise(1, 200_000);
        let tree = crate::host_fs::test_bridge::TreeMounted::new(
            "content://com.android.externalstorage.documents/tree/primary%3ANoRoom",
        );
        let zip = || {
            export_store_zip(
                &root,
                "notes",
                Default::default(),
                &tree.root,
                &test_job_id(),
            )
        };
        let packed = |compression| {
            let options = VaultSevenZipSection {
                compression,
                ..Default::default()
            };
            let password = b"pass-word-ok";
            export_logical_seven_zip(
                &root,
                "notes",
                password,
                Some(password),
                Some(&options),
                EVERYTHING,
                &tree.root,
                &test_job_id(),
            )
        };
        tree.bridge.free_at_most.store(150_000, Ordering::Relaxed);
        assert!(matches!(zip(), Err(UprivError::ExportSpaceShort)));
        assert!(matches!(
            packed(crate::settings::vault_settings::SevenZipCompression::None),
            Err(UprivError::ExportSpaceShort)
        ));
        crate::vault::wait_for_partials();
        assert!(tree.names().is_empty(), "{:?}", tree.names());
        packed(crate::settings::vault_settings::SevenZipCompression::Low).unwrap();

        tree.bridge.free_at_most.store(u64::MAX, Ordering::Relaxed);
        zip().unwrap();
        packed(crate::settings::vault_settings::SevenZipCompression::None).unwrap();
        assert_eq!(tree.names().len(), 3);
    }

    #[test]
    fn a_stop_in_the_middle_of_any_export_ends_it_and_leaves_the_vault_usable() {
        let (_tmp, root) = vault_of_noise(6, 4 * 1024 * 1024);
        for format in ["zip", "7z", "7z with no password", "plain"] {
            let out = tempfile::tempdir().unwrap();
            // A drive that takes long to free a file: the stop answers first.
            let hold = matches!(format, "zip" | "7z")
                .then(|| crate::vault::partial::held::hold_removals_under(out.path()));
            let id = test_job_id();
            // Stop the export once it has written something.
            let stopper = {
                let id = id.clone();
                std::thread::spawn(move || {
                    let started = std::time::Instant::now();
                    while started.elapsed() < std::time::Duration::from_secs(60) {
                        if crate::session::job_status(&id).is_some_and(|s| s.bytes_done > 0) {
                            stop_job(&id).unwrap();
                            return;
                        }
                        std::thread::sleep(std::time::Duration::from_millis(2));
                    }
                })
            };
            let started = std::time::Instant::now();
            let written = match format {
                "zip" => export_store_zip(&root, "notes", Default::default(), out.path(), &id),
                "7z" => export_logical_seven_zip(
                    &root,
                    "notes",
                    b"pass-word-ok",
                    Some(b"archive-pw-ok"),
                    None,
                    EVERYTHING,
                    out.path(),
                    &id,
                ),
                "7z with no password" => open_seven_zip(&root, b"pass-word-ok", out.path(), &id),
                _ => export_plain_zip(&root, "notes", b"pass-word-ok", EVERYTHING, out.path(), &id),
            };
            stopper.join().unwrap();
            assert!(
                matches!(written, Err(UprivError::JobStopped)),
                "{format}: {written:?}"
            );
            assert!(
                started.elapsed() < std::time::Duration::from_secs(30),
                "{format} took {:?} to stop",
                started.elapsed()
            );
            let mut next = None;
            if let Some(hold) = hold {
                let left = entry_names(out.path());
                assert_eq!(left.len(), 1, "{format}: {left:?}");
                assert!(
                    left[0].ends_with(crate::vault::export_folder::PART_SUFFIX),
                    "{format}: {left:?}"
                );
                let state = crate::runtime_state::load_runtime_state(&root).unwrap();
                assert_eq!(
                    state.unfinished_files.len(),
                    1,
                    "{format}: the record stays until its file is gone"
                );
                // The file still being removed holds its name.
                if format == "zip" {
                    let again = export_store_zip(
                        &root,
                        "notes",
                        Default::default(),
                        out.path(),
                        &test_job_id(),
                    )
                    .unwrap();
                    assert_eq!(again.number, 2);
                    next = again
                        .path
                        .file_name()
                        .map(|name| name.to_string_lossy().into_owned());
                }
                drop(hold);
            }
            // A ciphertext file is removed, and a readable one overwritten,
            // behind the stop.
            crate::vault::wait_for_partials();
            assert_eq!(
                entry_names(out.path()),
                Vec::from_iter(next),
                "{format} left a file"
            );
            let state = crate::runtime_state::load_runtime_state(&root).unwrap();
            assert!(state.unfinished_files.is_empty(), "{format} left a record");
            // Nothing the export held stays held.
            open_vault(&root, "notes", b"pass-word-ok").unwrap();
            close_vault(&root, "notes").unwrap();
        }
    }

    #[test]
    fn a_stop_while_the_zip_is_written_ends_it() {
        let (tmp, root) = vault_with_a_layout();
        let store = root.vault_store_dir("notes").unwrap();
        let opened = open_store(&store, b"pass-word-ok").unwrap();
        let dest = tmp.path().join("Notes plain text.zip.upriv-part");
        let id = test_job_id();
        let job = Job::start(&id).unwrap();
        stop_job(&id).unwrap();
        let written = write_plain_zip(
            LogicalSource {
                store_dir: &store,
                keys: &opened.keys,
            },
            &opened.index,
            &Package::new("Notes-plain-text", "notes"),
            &[],
            &dest,
            crate::host_fs::File::create(&dest).unwrap(),
            &job,
        );
        assert!(matches!(job.settle(written), Err(UprivError::JobStopped)));
    }

    #[test]
    fn a_plain_text_export_refuses_while_this_vault_is_open() {
        let (_tmp, root) = notes_root();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert!(matches!(
            plain_zip(&root, "notes", EVERYTHING),
            Err(UprivError::VaultMustBeClosed)
        ));
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_plain_text_zip_reports_what_it_carries() {
        let (_tmp, root) = vault_with_a_layout();
        let probe = probe_import_zip_bytes(&plain_zip(&root, "notes", EVERYTHING).unwrap());
        let probe = probe.unwrap();
        assert_eq!(
            probe
                .settings
                .read()
                .map(|found| found.settings.vault.display_name.as_str()),
            Some("My notes")
        );
        assert!(probe.workspace);
        // The new vault takes the name as it was typed, which the settings hold.
        assert_eq!(probe.vault_name.as_deref(), Some("My notes"));
        let bare = probe_import_zip_bytes(&plain_zip(&root, "notes", VAULT_FILES_ONLY).unwrap());
        let bare = bare.unwrap();
        assert!(bare.settings.read().is_none());
        assert!(!bare.workspace);
        // With none, the vault folder: the id of the vault it came from.
        assert_eq!(bare.vault_name.as_deref(), Some("notes"));
    }

    #[test]
    fn a_plain_text_zip_comes_back_with_its_layout_and_without_the_folder() {
        let (_tmp, root) = vault_with_a_layout();
        let zip = plain_zip(&root, "notes", EVERYTHING).unwrap();
        let welcome = VaultWelcome {
            readme: "# Welcome\n",
            workspace: "{\"format_version\":1}\n",
        };
        let id = import_logical_files_zip(
            &root,
            sample_settings("copy", "Copy"),
            b"new-password",
            FAST_KDF,
            &zip,
            ImportExtras {
                welcome: Some(welcome),
                keep_workspace: true,
            },
            &test_job_id(),
        )
        .unwrap()
        .id;
        open_vault(&root, &id, b"new-password").unwrap();
        assert_eq!(root_names(&root, &id), ["docs", "empty"]);
        assert_eq!(read_layout(&root, &id), LAYOUT);
        close_vault(&root, &id).unwrap();
    }

    #[test]
    fn turning_the_layout_off_on_import_starts_clean_with_the_welcome() {
        let (_tmp, root) = vault_with_a_layout();
        let zip = plain_zip(&root, "notes", EVERYTHING).unwrap();
        let welcome = VaultWelcome {
            readme: "# Welcome\n",
            workspace: "{\"format_version\":1}\n",
        };
        let id = import_logical_files_zip(
            &root,
            sample_settings("copy", "Copy"),
            b"new-password",
            FAST_KDF,
            &zip,
            ImportExtras {
                welcome: Some(welcome),
                keep_workspace: false,
            },
            &test_job_id(),
        )
        .unwrap()
        .id;
        open_vault(&root, &id, b"new-password").unwrap();
        assert_eq!(root_names(&root, &id), ["README.md", "docs", "empty"]);
        assert_eq!(read_layout(&root, &id), welcome.workspace.as_bytes());
        close_vault(&root, &id).unwrap();
    }

    #[test]
    fn an_empty_vault_round_trips_without_a_stray_folder() {
        let (_tmp, root) = notes_root();
        let zip = plain_zip(&root, "notes", VAULT_FILES_ONLY).unwrap();
        let id = import_logical_files_zip(
            &root,
            sample_settings("copy", "Copy"),
            b"new-password",
            FAST_KDF,
            &zip,
            NO_EXTRAS,
            &test_job_id(),
        )
        .unwrap()
        .id;
        open_vault(&root, &id, b"new-password").unwrap();
        assert!(root_names(&root, &id).is_empty());
        close_vault(&root, &id).unwrap();
    }

    #[test]
    fn a_vault_with_one_top_folder_keeps_it() {
        let (_tmp, root) = notes_root();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        write_with_folders(&root, "notes", "/docs/hi.txt", b"hello");
        close_vault(&root, "notes").unwrap();
        let zip = plain_zip(&root, "notes", VAULT_FILES_ONLY).unwrap();
        let id = import_logical_files_zip(
            &root,
            sample_settings("copy", "Copy"),
            b"new-password",
            FAST_KDF,
            &zip,
            NO_EXTRAS,
            &test_job_id(),
        )
        .unwrap()
        .id;
        open_vault(&root, &id, b"new-password").unwrap();
        assert_eq!(root_names(&root, &id), ["docs"]);
        close_vault(&root, &id).unwrap();
    }

    #[test]
    fn a_vault_holding_an_unpacked_store_round_trips_as_files() {
        let (_tmp, root) = notes_root();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        write_with_folders(&root, "notes", "/store/header/vault.header", b"a document");
        close_vault(&root, "notes").unwrap();
        let zip = plain_zip(&root, "notes", VAULT_FILES_ONLY).unwrap();
        let id = import_logical_files_zip(
            &root,
            sample_settings("copy", "Copy"),
            b"new-password",
            FAST_KDF,
            &zip,
            NO_EXTRAS,
            &test_job_id(),
        )
        .unwrap()
        .id;
        open_vault(&root, &id, b"new-password").unwrap();
        assert_eq!(
            crate::vault::fs::fs_read_file(&root, &id, "/store/header/vault.header").unwrap(),
            b"a document"
        );
        close_vault(&root, &id).unwrap();
    }

    #[test]
    fn a_seven_zip_test_reads_the_settings_without_a_vault_file() {
        let (_tmp, root) = vault_with_a_layout();
        let bytes = seven_zip(&root, "notes", b"pass-word-ok").unwrap();
        let probe =
            probe_logical_seven_zip(&root, &bytes, b"pass-word-ok", &test_job_id()).unwrap();
        // The settings it carries name the vault.
        assert_eq!(probe.vault_name.as_deref(), Some("My notes"));
        let carried = probe.settings.read().expect("settings");
        assert_eq!(carried.settings.vault.display_name, "My notes");
        assert_eq!(carried.kdf, Some(FAST_KDF));
        assert!(matches!(
            probe_logical_seven_zip(&root, &bytes, b"not-the-password", &test_job_id()),
            Err(UprivError::WrongPassword)
        ));
    }

    /// Make the vault `id` a copy of the one `source` names.
    fn copy_of(root: &DataFolder, id: &str, source: &str) -> String {
        let settings = sample_settings(id, id);
        let copied =
            crate::vault::import_store(root, settings, source, None, false, &test_job_id());
        copied.unwrap().id
    }

    #[test]
    fn a_store_holding_a_file_of_its_own_beside_the_store_exports_and_imports() {
        let (_tmp, root) = vault_with_a_layout();
        let stray = "WARNING-OF-ANOTHER-NAME.md";
        crate::host_fs::write(
            root.vault_store_dir("notes").unwrap().join(stray),
            b"not ciphertext",
        )
        .unwrap();
        let out = tempfile::tempdir().unwrap();
        let exported = export_store_zip(
            &root,
            "notes",
            Default::default(),
            out.path(),
            &test_job_id(),
        )
        .unwrap();
        let imported = copy_of(&root, "imp-store", exported.path.to_str().unwrap());
        let store = root.vault_store_dir(&imported).unwrap();
        assert!(!store.join(stray).host_exists());
        assert!(store
            .join(crate::store::STORE_DANGER_FILE_NAME)
            .host_is_file());
        open_vault(&root, &imported, b"pass-word-ok").unwrap();
        assert_eq!(
            crate::vault::fs::fs_read_file(&root, &imported, "/docs/hi.txt").unwrap(),
            b"hello-export"
        );
        close_vault(&root, &imported).unwrap();
    }

    #[test]
    fn every_renamed_export_probes_and_imports_by_path() {
        let (_tmp, root) = vault_with_a_layout();
        let out = tempfile::tempdir().unwrap();
        let probe = |path: &Path| {
            let probed = crate::vault::probe_import_zip(&root, path.to_str().unwrap()).unwrap();
            // Its settings name the vault, whatever the file is called.
            assert_eq!(probed.vault_name.as_deref(), Some("My notes"));
            probed
        };

        // 1. Vault store zip export, renamed on disk.
        let store_exported = export_store_zip(
            &root,
            "notes",
            Default::default(),
            out.path(),
            &test_job_id(),
        )
        .unwrap();
        let renamed_store = out.path().join("renamed-store.zip");
        crate::host_fs::replace_unflushed(&store_exported.path, &renamed_store).unwrap();
        assert_eq!(probe(&renamed_store).kind, ImportProbeKind::Store);
        let imported_store = copy_of(&root, "imp-store", renamed_store.to_str().unwrap());
        open_vault(&root, &imported_store, b"pass-word-ok").unwrap();
        assert_eq!(
            crate::vault::fs::fs_read_file(&root, &imported_store, "/docs/hi.txt").unwrap(),
            b"hello-export"
        );
        close_vault(&root, &imported_store).unwrap();

        // 2. Single backup export, renamed on disk.
        let backups = crate::vault::list_backups(&root, "notes").unwrap();
        let backup_exported = crate::vault::export_backups(
            &root,
            "notes",
            std::slice::from_ref(&backups[0].key),
            out.path(),
            &test_job_id(),
        )
        .unwrap();
        let renamed_backup = out.path().join("renamed-backup.zip");
        crate::host_fs::replace_unflushed(&backup_exported.path, &renamed_backup).unwrap();
        assert_eq!(probe(&renamed_backup).kind, ImportProbeKind::Store);
        let imported_backup = copy_of(&root, "imp-backup", renamed_backup.to_str().unwrap());
        open_vault(&root, &imported_backup, b"pass-word-ok").unwrap();
        assert_eq!(
            crate::vault::fs::fs_read_file(&root, &imported_backup, "/docs/hi.txt").unwrap(),
            b"hello-export"
        );
        close_vault(&root, &imported_backup).unwrap();

        // The backup zip itself, with `.upriv-meta/` beside its vault folder,
        // is a store zip too, by its path and by its key.
        assert_eq!(probe(&backups[0].path).kind, ImportProbeKind::Store);
        let locator = format!("backup:notes/{}", backups[0].key);
        assert_eq!(probe(Path::new(&locator)).kind, ImportProbeKind::Store);
        let from_backup = copy_of(&root, "imp-key", &locator);
        // A new vault never keeps `.upriv-meta/`.
        for imported in [&imported_backup, &from_backup] {
            let dir = root.vault_dir(imported).unwrap();
            assert!(
                !dir.join(crate::store::META_DIR).host_exists(),
                "{imported}"
            );
            assert!(!dir
                .join(crate::paths::STORE_DIR_NAME)
                .join(crate::store::META_DIR)
                .host_exists());
        }

        // 3. Plain-text zip export, renamed on disk.
        let plain_exported = export_plain_zip(
            &root,
            "notes",
            b"pass-word-ok",
            EVERYTHING,
            out.path(),
            &test_job_id(),
        )
        .unwrap();
        let renamed_plain = out.path().join("renamed-plain.zip");
        crate::host_fs::replace_unflushed(&plain_exported.path, &renamed_plain).unwrap();
        let probed_plain = probe(&renamed_plain);
        assert_eq!(probed_plain.kind, ImportProbeKind::FilesZip);
        assert!(probed_plain.workspace);
        let imported_plain = crate::vault::import_logical_files_zip_path(
            &root,
            sample_settings("imp-plain", "Imp plain"),
            b"new-password",
            FAST_KDF,
            &renamed_plain,
            KEEP_LAYOUT,
            Default::default(),
            &test_job_id(),
        )
        .unwrap()
        .id;
        open_vault(&root, &imported_plain, b"new-password").unwrap();
        assert_eq!(
            crate::vault::fs::fs_read_file(&root, &imported_plain, "/docs/hi.txt").unwrap(),
            b"hello-export"
        );
        assert_eq!(read_layout(&root, &imported_plain), LAYOUT);
        close_vault(&root, &imported_plain).unwrap();

        // 4. Portable .7z export, renamed on disk, also checking raw member layout.
        let seven_exported = export_logical_seven_zip(
            &root,
            "notes",
            b"pass-word-ok",
            Some(b"archive-pw-ok"),
            None,
            EVERYTHING,
            out.path(),
            &test_job_id(),
        )
        .unwrap();
        let renamed_seven = out.path().join("renamed-seven.7z");
        crate::host_fs::replace_unflushed(&seven_exported.path, &renamed_seven).unwrap();
        {
            let reader = sevenz_rust2::ArchiveReader::new(
                crate::host_fs::File::open(&renamed_seven).unwrap(),
                sevenz_rust2::Password::new("archive-pw-ok"),
            )
            .unwrap();
            let raw_names: Vec<&str> = reader
                .archive()
                .files
                .iter()
                .map(|entry| entry.name())
                .collect();
            assert!(
                raw_names.contains(&"My notes-sevenzip/.upriv-meta/vault_settings.toml"),
                "{raw_names:?}"
            );
            assert!(
                raw_names.contains(&"My notes-sevenzip/notes/docs/hi.txt"),
                "{raw_names:?}"
            );
            assert!(
                raw_names
                    .iter()
                    .all(|name| name.starts_with("My notes-sevenzip/")),
                "{raw_names:?}"
            );
        }
        let probed_seven = crate::vault::probe_logical_seven_zip_path(
            &root,
            &renamed_seven,
            b"archive-pw-ok",
            &test_job_id(),
        )
        .unwrap();
        assert_eq!(probed_seven.vault_name.as_deref(), Some("My notes"));
        let imported_seven = crate::vault::import_logical_seven_zip_path(
            &root,
            sample_settings("imp-seven", "Imp seven"),
            b"new-password",
            FAST_KDF,
            &renamed_seven,
            b"archive-pw-ok",
            KEEP_LAYOUT,
            Default::default(),
            &test_job_id(),
        )
        .unwrap()
        .id;
        open_vault(&root, &imported_seven, b"new-password").unwrap();
        assert_eq!(
            crate::vault::fs::fs_read_file(&root, &imported_seven, "/docs/hi.txt").unwrap(),
            b"hello-export"
        );
        assert_eq!(read_layout(&root, &imported_seven), LAYOUT);
        close_vault(&root, &imported_seven).unwrap();
    }

    #[test]
    fn a_seven_zip_of_root_files_finds_its_vault_folder_from_every_member() {
        // No folder in the vault: the settings beside the vault folder are the
        // archive's first member, and they do not name that folder.
        let (_tmp, root) = notes_root();
        let bytes = seven_zip(&root, "notes", b"pass-word-ok").unwrap();
        let probe =
            probe_logical_seven_zip(&root, &bytes, b"pass-word-ok", &test_job_id()).unwrap();
        assert_eq!(probe.vault_name.as_deref(), Some("My notes"));
        assert!(probe.settings.read().is_some());
    }

    #[test]
    fn a_seven_zip_with_visible_names_still_checks_the_password_on_its_settings() {
        let (_tmp, root) = vault_with_a_layout();
        let out = tempfile::tempdir().unwrap();
        for compression in [
            crate::settings::vault_settings::SevenZipCompression::None,
            crate::settings::vault_settings::SevenZipCompression::Medium,
        ] {
            let options = VaultSevenZipSection {
                encrypt_file_names: false,
                compression,
            };
            let file = export_logical_seven_zip(
                &root,
                "notes",
                b"pass-word-ok",
                Some(b"pass-word-ok"),
                Some(&options),
                EVERYTHING,
                out.path(),
                &test_job_id(),
            )
            .unwrap();
            let bytes = crate::host_fs::read(&file.path).unwrap();
            assert!(
                probe_logical_seven_zip(&root, &bytes, b"pass-word-ok", &test_job_id())
                    .unwrap()
                    .settings
                    .read()
                    .is_some()
            );
            assert!(matches!(
                probe_logical_seven_zip(&root, &bytes, b"not-the-password", &test_job_id()),
                Err(UprivError::WrongPassword)
            ));
        }
    }

    #[test]
    fn the_settings_keep_their_own_first_block() {
        let (_tmp, root) = vault_with_a_layout();
        let out = tempfile::tempdir().unwrap();
        let options = VaultSevenZipSection {
            compression: crate::settings::vault_settings::SevenZipCompression::High,
            ..VaultSevenZipSection::default()
        };
        let file = export_logical_seven_zip(
            &root,
            "notes",
            b"pass-word-ok",
            Some(b"pass-word-ok"),
            Some(&options),
            EVERYTHING,
            out.path(),
            &test_job_id(),
        )
        .unwrap();
        let bytes = crate::host_fs::read(&file.path).unwrap();
        assert!(
            probe_logical_seven_zip(&root, &bytes, b"pass-word-ok", &test_job_id())
                .unwrap()
                .settings
                .read()
                .is_some()
        );
        let id = import_logical_seven_zip(
            &root,
            sample_settings("copy", "Copy"),
            b"pass-word-ok",
            FAST_KDF,
            &bytes,
            b"pass-word-ok",
            KEEP_LAYOUT,
            &test_job_id(),
        )
        .unwrap()
        .id;
        open_vault(&root, &id, b"pass-word-ok").unwrap();
        assert_eq!(read_layout(&root, &id), LAYOUT);
        close_vault(&root, &id).unwrap();
    }

    #[test]
    fn a_seven_zip_comes_back_with_its_layout_and_without_the_folder() {
        let (_tmp, root) = vault_with_a_layout();
        let bytes = seven_zip(&root, "notes", b"pass-word-ok").unwrap();
        let id = import_logical_seven_zip(
            &root,
            sample_settings("copy", "Copy"),
            b"pass-word-ok",
            FAST_KDF,
            &bytes,
            b"pass-word-ok",
            KEEP_LAYOUT,
            &test_job_id(),
        )
        .unwrap()
        .id;
        open_vault(&root, &id, b"pass-word-ok").unwrap();
        assert_eq!(root_names(&root, &id), ["docs", "empty"]);
        assert_eq!(read_layout(&root, &id), LAYOUT);
        close_vault(&root, &id).unwrap();
    }

    #[test]
    fn a_seven_zip_with_the_toggles_off_imports_with_nothing_to_read() {
        let (_tmp, root) = vault_with_a_layout();
        let out = tempfile::tempdir().unwrap();
        let file = export_logical_seven_zip(
            &root,
            "notes",
            b"pass-word-ok",
            Some(b"pass-word-ok"),
            None,
            VAULT_FILES_ONLY,
            out.path(),
            &test_job_id(),
        )
        .unwrap();
        let bytes = crate::host_fs::read(&file.path).unwrap();
        // With no settings carried, the vault folder names it: the id of the
        // vault it came from.
        let probe =
            probe_logical_seven_zip(&root, &bytes, b"pass-word-ok", &test_job_id()).unwrap();
        assert!(probe.settings.read().is_none());
        assert_eq!(probe.vault_name.as_deref(), Some("notes"));
        let id = import_logical_seven_zip(
            &root,
            sample_settings("copy", "Copy"),
            b"pass-word-ok",
            FAST_KDF,
            &bytes,
            b"pass-word-ok",
            KEEP_LAYOUT,
            &test_job_id(),
        )
        .unwrap()
        .id;
        open_vault(&root, &id, b"pass-word-ok").unwrap();
        assert_eq!(root_names(&root, &id), ["docs", "empty"]);
        assert!(read_layout(&root, &id).is_empty());
        close_vault(&root, &id).unwrap();
    }

    #[test]
    fn a_vault_never_holds_the_meta_folder_name() {
        let (_tmp, root) = notes_root();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert!(fs_mkdir(&root, "notes", "/.upriv-meta").is_err());
        assert!(fs_write_file(&root, "notes", "/.upriv-meta/vault_settings.toml", b"x").is_err());
        // The folder is there, so the name alone refuses the file.
        fs_mkdir(&root, "notes", "/docs").unwrap();
        assert!(fs_write_file(&root, "notes", "/docs/.upriv-meta", b"x").is_err());
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn export_refuses_while_the_vault_is_held() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let vault_dir = root.vault_dir("notes").unwrap();
        let _held = PreparingGuard::enter(&vault_dir);
        let err = store_zip(&root, "notes").unwrap_err();
        assert!(matches!(err, UprivError::VaultBusy));
    }

    #[test]
    fn export_refuses_while_this_vault_is_open() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        let err = store_zip(&root, "notes").unwrap_err();
        assert!(matches!(err, UprivError::VaultMustBeClosed));
        let err = seven_zip(&root, "notes", b"pass-word-ok").unwrap_err();
        assert!(matches!(err, UprivError::VaultMustBeClosed));
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn export_allows_while_another_vault_is_open() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        create_vault(
            &root,
            sample_settings("other", "Other"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        open_vault(&root, "other", b"pass-word-ok").unwrap();
        let zip = store_zip(&root, "notes").unwrap();
        assert_eq!(&zip[..2], b"PK");
        close_vault(&root, "other").unwrap();
    }

    #[test]
    fn a_stopped_export_writes_nothing_and_frees_the_vault() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let out = tempfile::tempdir().unwrap();
        let job = test_job_id();
        stop_job(&job).unwrap();
        assert!(matches!(
            export_store_zip(&root, "notes", Default::default(), out.path(), &job),
            Err(UprivError::JobStopped)
        ));

        let job = test_job_id();
        stop_job(&job).unwrap();
        assert!(matches!(
            export_logical_seven_zip(
                &root,
                "notes",
                b"pass-word-ok",
                Some(b"archive-pw-ok"),
                None,
                EVERYTHING,
                out.path(),
                &job
            ),
            Err(UprivError::JobStopped)
        ));
        assert!(entry_names(out.path()).is_empty());

        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_stop_during_the_pack_ends_it() {
        let (tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        write_with_folders(&root, "notes", "/docs/hi.txt", b"hello-export");
        close_vault(&root, "notes").unwrap();
        let vault_dir = root.vault_dir("notes").unwrap();
        let store = vault_dir.join(crate::paths::STORE_DIR_NAME);
        let opened = open_store(&store, b"pass-word-ok").unwrap();
        let dest = tmp.path().join("Notes.7z");
        let id = test_job_id();
        let job = Job::start(&id).unwrap();
        stop_job(&id).unwrap();
        let packed = pack_logical_seven_zip(
            LogicalSource {
                store_dir: &store,
                keys: &opened.keys,
            },
            &opened.index,
            Some(b"pass-word-ok"),
            &VaultSevenZipSection::default(),
            ArchiveLayout {
                package_folder: "Notes-sevenzip",
                vault_folder: "Notes-sevenzip/notes",
                meta_files: &[],
            },
            crate::host_fs::File::create(&dest).unwrap(),
            &job,
        );
        assert!(matches!(job.settle(packed), Err(UprivError::JobStopped)));
    }

    /// Export timings on this machine, by format, beside a decrypt of the
    /// same files and a plain write of as many bytes. Needs about 3 GiB free
    /// in the temp dir:
    /// `cargo test --release -p upriv-core --lib export_cost_report -- --ignored --nocapture`
    /// With `TMPDIR=/dev/shm` the vault is in RAM; `UPRIV_EXPORT_COST_OUT`
    /// then puts only the exports on the drive under test.
    #[test]
    #[ignore]
    fn export_cost_report() {
        use std::io::Write;
        let (_tmp, root) = notes_root();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        let piece: Vec<u8> = (0..4 * 1024 * 1024).map(|i| (i * 7 % 251) as u8).collect();
        for file in 0..8 {
            for at in 0..16u64 {
                let path = format!("/big{file}.bin");
                crate::vault::fs_write_range(&root, "notes", &path, at * 4 * 1024 * 1024, &piece)
                    .unwrap();
            }
        }
        fs_mkdir(&root, "notes", "/small").unwrap();
        for i in 0..2000 {
            fs_write_file(&root, "notes", &format!("/small/{i}.txt"), &piece[..4096]).unwrap();
        }
        close_vault(&root, "notes").unwrap();
        let out = match std::env::var_os("UPRIV_EXPORT_COST_OUT") {
            Some(dir) => tempfile::tempdir_in(dir),
            None => tempfile::tempdir(),
        }
        .unwrap();
        let timed = |label: &str, run: &dyn Fn()| {
            let started = std::time::Instant::now();
            run();
            eprintln!("{label}: {:?}", started.elapsed());
        };

        timed("decrypt only", &|| {
            let mut bytes = 0u64;
            with_logical_store(&root, "notes", b"pass-word-ok", |_, source, index| {
                for node in super::super::seven_zip_pack::export_file_nodes(
                    index,
                    &crate::store::is_reserved_logical,
                ) {
                    crate::store::read_file_chunks_keeping(
                        source.store_dir,
                        source.keys,
                        node,
                        |chunk| {
                            bytes += chunk.len() as u64;
                            Ok(())
                        },
                    )?;
                }
                Ok(())
            })
            .unwrap();
            eprintln!("  {bytes} bytes");
        });
        timed("write and fsync 520 MiB", &|| {
            let path = out.path().join("raw.bin");
            let mut file = std::fs::File::create(&path).unwrap();
            for _ in 0..130 {
                file.write_all(&piece).unwrap();
            }
            file.sync_all().unwrap();
            std::fs::remove_file(path).unwrap();
        });
        timed("store zip", &|| {
            export_store_zip(
                &root,
                "notes",
                Default::default(),
                out.path(),
                &test_job_id(),
            )
            .unwrap();
        });
        timed("plain-text zip", &|| {
            export_plain_zip(
                &root,
                "notes",
                b"pass-word-ok",
                EVERYTHING,
                out.path(),
                &test_job_id(),
            )
            .unwrap();
        });
        timed(".7z", &|| {
            export_logical_seven_zip(
                &root,
                "notes",
                b"pass-word-ok",
                Some(b"archive-pw-ok"),
                None,
                EVERYTHING,
                out.path(),
                &test_job_id(),
            )
            .unwrap();
        });
        crate::vault::wait_for_partials();
    }

    #[test]
    fn seven_zip_export_encrypts_with_separate_archive_password() {
        let (_tmp, root) = notes_root();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        fs_write_file(&root, "notes", "/secret.txt", b"hello separate password").unwrap();
        close_vault(&root, "notes").unwrap();

        let out = tempfile::tempdir().unwrap();
        let file = export_logical_seven_zip(
            &root,
            "notes",
            b"pass-word-ok",
            Some(b"separate-7z-pass"),
            None,
            EVERYTHING,
            out.path(),
            &test_job_id(),
        )
        .unwrap();
        let bytes = crate::host_fs::read(&file.path).unwrap();

        assert!(probe_logical_seven_zip(&root, &bytes, b"pass-word-ok", &test_job_id()).is_err());
        let probed =
            probe_logical_seven_zip(&root, &bytes, b"separate-7z-pass", &test_job_id()).unwrap();
        assert_eq!(probed.vault_name.as_deref(), Some("My notes"));
        import_logical_seven_zip(
            &root,
            sample_settings("notes-copy", "Notes copy"),
            b"new-vault-pass",
            FAST_KDF,
            &bytes,
            b"separate-7z-pass",
            NO_EXTRAS,
            &test_job_id(),
        )
        .unwrap();
        open_vault(&root, "notes-copy", b"new-vault-pass").unwrap();
        assert_eq!(
            crate::vault::fs_read_file(&root, "notes-copy", "/secret.txt").unwrap(),
            b"hello separate password"
        );
        close_vault(&root, "notes-copy").unwrap();
    }

    #[test]
    fn importers_accept_repacked_single_folder_and_loose_archives() {
        use std::io::{Cursor, Write};
        let (_tmp, root) = vault_with_a_layout();

        // 1. Store zip re-packed as a single `<vault_id>/` folder without outer wrapper.
        let store_dir = root.vault_store_dir("notes").unwrap();
        let settings_bytes = snapshot_settings_bytes(&root.vault_dir("notes").unwrap()).unwrap();
        let out = tempfile::tempdir().unwrap();
        let single_store_path = out.path().join("repacked-store.zip");
        zip_store_with_settings_to_path(
            &store_dir,
            &StoreEnvelope::export(Package::single_folder("notes")),
            &settings_bytes,
            "20261202190000",
            false,
            &[],
            &single_store_path,
            crate::host_fs::File::create(&single_store_path).unwrap(),
            &HashSet::new(),
            &Job::untracked(),
        )
        .unwrap();
        let single_store = single_store_path.to_str().unwrap();
        let probed_store = crate::vault::probe_import_zip(&root, single_store).unwrap();
        assert_eq!(probed_store.kind, ImportProbeKind::Store);
        assert_eq!(probed_store.vault_name.as_deref(), Some("My notes"));
        // A store zip carries no effort of its own: its header names it.
        let effort = probed_store.settings.read().and_then(|read| read.kdf);
        assert_eq!(effort, Some(FAST_KDF));
        let imported_store = copy_of(&root, "repacked-store", single_store);
        open_vault(&root, &imported_store, b"pass-word-ok").unwrap();
        assert_eq!(
            crate::vault::fs_read_file(&root, &imported_store, "/docs/hi.txt").unwrap(),
            b"hello-export"
        );
        close_vault(&root, &imported_store).unwrap();

        // 2. Plain-text zip re-packed without outer folder or zip comment, keeping `.upriv-meta/`.
        let mut repacked_plain = Cursor::new(Vec::new());
        {
            let mut zip = zip::ZipWriter::new(&mut repacked_plain);
            let opts = zip::write::FileOptions::default()
                .compression_method(zip::CompressionMethod::Stored);
            zip.start_file(".upriv-meta/vault_settings.toml", opts)
                .unwrap();
            zip.write_all(&settings_bytes).unwrap();
            zip.start_file(".upriv-meta/.upriv-workspace.json", opts)
                .unwrap();
            zip.write_all(LAYOUT).unwrap();
            zip.start_file("notes/docs/hi.txt", opts).unwrap();
            zip.write_all(b"repacked-plain").unwrap();
            zip.finish().unwrap();
        }
        let repacked_plain = repacked_plain.into_inner();
        let probed_plain = probe_import_zip_bytes(&repacked_plain).unwrap();
        assert_eq!(probed_plain.kind, ImportProbeKind::FilesZip);
        assert_eq!(probed_plain.vault_name.as_deref(), Some("My notes"));
        assert!(probed_plain.workspace);
        let imported_plain = import_logical_files_zip(
            &root,
            sample_settings("repacked-plain", "Repacked plain"),
            b"new-password",
            FAST_KDF,
            &repacked_plain,
            KEEP_LAYOUT,
            &test_job_id(),
        )
        .unwrap()
        .id;
        open_vault(&root, &imported_plain, b"new-password").unwrap();
        assert_eq!(
            crate::vault::fs_read_file(&root, &imported_plain, "/docs/hi.txt").unwrap(),
            b"repacked-plain"
        );
        assert_eq!(read_layout(&root, &imported_plain), LAYOUT);
        close_vault(&root, &imported_plain).unwrap();

        // 3. `.7z` re-packed without outer folder, keeping `.upriv-meta/`.
        let mut repacked_7z = Cursor::new(Vec::new());
        {
            let mut writer = sevenz_rust2::ArchiveWriter::new(&mut repacked_7z).unwrap();
            let pw = sevenz_rust2::Password::new("archive-pw");
            writer.set_encrypt_header(true);
            writer.set_content_methods(vec![
                sevenz_rust2::encoder_options::AesEncoderOptions::new(pw.clone()).into(),
                sevenz_rust2::EncoderMethod::COPY.into(),
            ]);
            writer
                .push_archive_entries(
                    vec![
                        sevenz_rust2::ArchiveEntry::new_file(".upriv-meta/vault_settings.toml"),
                        sevenz_rust2::ArchiveEntry::new_file(".upriv-meta/.upriv-workspace.json"),
                        sevenz_rust2::ArchiveEntry::new_file("notes/docs/hi.txt"),
                    ],
                    vec![
                        sevenz_rust2::SourceReader::new(Cursor::new(settings_bytes.as_slice())),
                        sevenz_rust2::SourceReader::new(Cursor::new(LAYOUT)),
                        sevenz_rust2::SourceReader::new(Cursor::new(b"repacked-7z".as_slice())),
                    ],
                )
                .unwrap();
            writer.finish().unwrap();
        }
        let repacked_7z = repacked_7z.into_inner();
        let probed_repacked_7z =
            probe_logical_seven_zip(&root, &repacked_7z, b"archive-pw", &test_job_id()).unwrap();
        assert_eq!(probed_repacked_7z.vault_name.as_deref(), Some("My notes"));
        let imported_repacked_7z = import_logical_seven_zip(
            &root,
            sample_settings("repacked-7z", "Repacked 7z"),
            b"new-password",
            FAST_KDF,
            &repacked_7z,
            b"archive-pw",
            KEEP_LAYOUT,
            &test_job_id(),
        )
        .unwrap()
        .id;
        open_vault(&root, &imported_repacked_7z, b"new-password").unwrap();
        assert_eq!(
            crate::vault::fs_read_file(&root, &imported_repacked_7z, "/docs/hi.txt").unwrap(),
            b"repacked-7z"
        );
        assert_eq!(read_layout(&root, &imported_repacked_7z), LAYOUT);
        close_vault(&root, &imported_repacked_7z).unwrap();

        // 4. Hand-made `.7z` with loose files and multiple folders at archive root.
        let mut loose_7z = Cursor::new(Vec::new());
        {
            let mut writer = sevenz_rust2::ArchiveWriter::new(&mut loose_7z).unwrap();
            let pw = sevenz_rust2::Password::new("loose-pw");
            writer.set_encrypt_header(true);
            writer.set_content_methods(vec![
                sevenz_rust2::encoder_options::AesEncoderOptions::new(pw).into(),
                sevenz_rust2::EncoderMethod::COPY.into(),
            ]);
            writer
                .push_archive_entries(
                    vec![
                        sevenz_rust2::ArchiveEntry::new_file("readme.txt"),
                        sevenz_rust2::ArchiveEntry::new_file("docs/a.txt"),
                        sevenz_rust2::ArchiveEntry::new_file("photos/b.txt"),
                    ],
                    vec![
                        sevenz_rust2::SourceReader::new(Cursor::new(b"root".as_slice())),
                        sevenz_rust2::SourceReader::new(Cursor::new(b"doc".as_slice())),
                        sevenz_rust2::SourceReader::new(Cursor::new(b"pic".as_slice())),
                    ],
                )
                .unwrap();
            writer.finish().unwrap();
        }
        let loose_7z = loose_7z.into_inner();
        let probed_loose =
            probe_logical_seven_zip(&root, &loose_7z, b"loose-pw", &test_job_id()).unwrap();
        assert!(probed_loose.settings.read().is_none());
        assert_eq!(probed_loose.vault_name, None);
        let imported_loose = import_logical_seven_zip(
            &root,
            sample_settings("loose-7z", "Loose 7z"),
            b"new-password",
            FAST_KDF,
            &loose_7z,
            b"loose-pw",
            NO_EXTRAS,
            &test_job_id(),
        )
        .unwrap()
        .id;
        open_vault(&root, &imported_loose, b"new-password").unwrap();
        assert_eq!(
            crate::vault::fs_read_file(&root, &imported_loose, "/readme.txt").unwrap(),
            b"root"
        );
        assert_eq!(
            crate::vault::fs_read_file(&root, &imported_loose, "/docs/a.txt").unwrap(),
            b"doc"
        );
        assert_eq!(
            crate::vault::fs_read_file(&root, &imported_loose, "/photos/b.txt").unwrap(),
            b"pic"
        );
        close_vault(&root, &imported_loose).unwrap();
    }
}
