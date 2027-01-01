//! A vault folder whose `vault_settings.toml` does not load comes back to the list
//! when that is safe.
//!
//! - A folder renamed outside Upriv takes the id of its name, and the vault
//!   the name of that id. A folder whose name is no vault id is renamed to the
//!   id it gives, with a number while something else holds that one. The
//!   vault's group, last-opened pointer, `persistence.json`, `state.json`
//!   records, and its backups beside `.upriv` (`upriv-backups/<id>/`, unless a
//!   folder of the new id is already there) follow that id.
//! - A missing `vault_settings.toml` is written with the defaults: `encrypted`,
//!   its unlocked folder off. One that cannot be salvaged is
//!   quarantined as `vault_settings.toml.corrupt.<stamp>` first, and the defaults
//!   written in its place keep the `[deleting]` or `[importing]` mark its text
//!   still shows. Each says so once (a file notice).
//!
//! A folder stays out of the list, untouched, when its `vault_settings.toml` could not
//! be read (it may be fine: a drive that did not answer, a permission), when a
//! newer Upriv wrote it, when it is a copy (the folder of the id it was
//! written under is still there, or another vault lists the same backups
//! outside the data folder, which this one's rotation would delete), and while
//! anything uses it.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use crate::host_fs::HostFsQuery;

use crate::error::{Result, UprivError};
use crate::folder_list::backup_dirs::holds_nothing_of_the_persons;
use crate::logging::{log_event, LogLevel};
use crate::paths::listing::folders_through;
use crate::paths::{
    vault_folder_name, vault_id_is_valid, vault_id_of, DataFolder, STORE_DIR_NAME,
    VAULT_NAME_MAX_LEN,
};
use crate::renames::{rename_durable, RenameError};
use crate::runtime_state::hold_vault;
use crate::session::{
    ensure_data_folder_idle, is_vault_closing_at, is_vault_open_at, is_vault_preparing_at,
    with_vault_dir_lock, with_vault_registry_lock,
};
use crate::settings::file_notices::{note_missing, NoticeVault};
use crate::settings::tolerant::FileKind;
use crate::settings::vault_settings::{
    default_recovered_settings, marks_in_text, name_of_id, read_vault_settings_file,
    vault_settings_path, VaultSettings, VaultSettingsFile,
};
use crate::settings::{remap_grouped_vault_id, save_vault_settings};
use crate::store::utf16_prefix;

use super::backup::MovedBackups;
use super::persistence::{
    load_vault_persistence, save_vault_persistence, VaultPersistence, DEFAULT_FOLDER_REF,
};
use super::taken_names::refuse_taken;

/// Bring the folder `vault_dir` of `root`, whose `vault_settings.toml` did not load,
/// back to the list. Returns where it is now (its name may have changed) and
/// the settings written for it; `None` leaves it as it is, out of this listing.
pub(super) fn recover_vault_dir(
    root: &DataFolder,
    vault_dir: &Path,
) -> Option<(PathBuf, VaultSettings)> {
    if !idle_store(vault_dir) {
        return None;
    }
    let file = read_vault_settings_file(vault_dir);
    if matches!(file, VaultSettingsFile::Unknown | VaultSettingsFile::TooNew) {
        return None;
    }
    let dir_name = vault_dir.file_name()?.to_str()?.to_string();
    let saved = load_vault_persistence(vault_dir).ok().flatten();
    let written = written_id(&file, saved.as_ref());
    if is_copy(
        root,
        vault_dir,
        &dir_name,
        written.as_deref(),
        saved.as_ref(),
    ) {
        log_event(
            LogLevel::Warn,
            "vault_folder_copy_left",
            &[("of", written.as_deref().unwrap_or(""))],
        );
        return None;
    }
    // The core of an app that went away may still be closing it. A folder
    // whose name is no vault id has no lock.
    let _held = [Some(dir_name.as_str()), written.as_deref()]
        .into_iter()
        .flatten()
        .filter(|id| vault_id_is_valid(id))
        .map(|id| hold_vault(root, id).ok())
        .collect::<Option<Vec<_>>>()?;
    let recovered = with_vault_registry_lock(|| {
        ensure_data_folder_idle(root.root())?;
        let (dir, id) = settle_folder(root, vault_dir, &dir_name)?;
        let settings =
            with_vault_dir_lock(&dir, || write_vault_settings(&dir, &id, &dir_name, file))?;
        if dir_name != id {
            // Renamed or decomposed together with the vault's folder.
            let _ = follow_backups(root, &dir, &dir_name, &id);
        }
        if let Some(from) = written.as_deref().filter(|from| *from != id) {
            follow_id(root, &dir, from, &id);
        }
        Ok((dir, settings))
    });
    recovered.ok()
}

pub(crate) fn idle_store(vault_dir: &Path) -> bool {
    readable_store(vault_dir) && !in_use(vault_dir)
}

pub(crate) fn readable_store(vault_dir: &Path) -> bool {
    holds_store(vault_dir) && !super::unfinished::has_creating_marker(vault_dir)
}

fn holds_store(vault_dir: &Path) -> bool {
    crate::host_fs::symlink_metadata(vault_dir.join(STORE_DIR_NAME))
        .is_ok_and(|meta| !meta.file_type().is_symlink() && meta.host_is_dir())
}

/// A session, a close, or a create, import, or export hold on the folder.
fn in_use(vault_dir: &Path) -> bool {
    is_vault_open_at(vault_dir)
        || is_vault_closing_at(vault_dir)
        || is_vault_preparing_at(vault_dir)
}

/// The id the vault was last written under: its `vault_settings.toml`'s, or else its
/// `persistence.json`'s. Only a valid vault id names a folder.
fn written_id(file: &VaultSettingsFile, saved: Option<&VaultPersistence>) -> Option<String> {
    let from_settings = match file {
        VaultSettingsFile::Parsed(settings) => Some(settings.vault.id.trim()),
        _ => None,
    };
    from_settings
        .filter(|id| vault_id_is_valid(id))
        .or_else(|| {
            saved
                .map(|saved| saved.vault_id.trim())
                .filter(|id| vault_id_is_valid(id))
        })
        .map(str::to_string)
}

/// True when `vault_dir` is a copy of a vault still in the data folder: the
/// folder of the id it was written under (`written`) holds a vault, or
/// another vault's `persistence.json` lists one of the backups outside the
/// data folder that this one's lists.
fn is_copy(
    root: &DataFolder,
    vault_dir: &Path,
    dir_name: &str,
    written: Option<&str>,
    saved: Option<&VaultPersistence>,
) -> bool {
    let original_there = written.filter(|id| *id != dir_name).is_some_and(|id| {
        root.vault_dir(id)
            .is_ok_and(|dir| dir.host_is_dir() && !super::vault_folder_is_free(&dir))
    });
    original_there || shares_outside_backups(root, vault_dir, saved)
}

fn shares_outside_backups(
    root: &DataFolder,
    vault_dir: &Path,
    saved: Option<&VaultPersistence>,
) -> bool {
    let Some(mine) = saved.map(outside_zips).filter(|zips| !zips.is_empty()) else {
        return false;
    };
    // A folder that cannot be listed cannot prove this one alone.
    let Ok(others) = folders_through(&root.vaults_dir()) else {
        return true;
    };
    others.into_iter().any(|other| {
        other != vault_dir
            && load_vault_persistence(&other)
                .ok()
                .flatten()
                .is_some_and(|theirs| !outside_zips(&theirs).is_disjoint(&mine))
    })
}

/// The zips outside the data folder that `saved` lists, by folder and name.
fn outside_zips(saved: &VaultPersistence) -> HashSet<(String, String)> {
    saved
        .backups_written
        .iter()
        .filter(|written| written.folder != DEFAULT_FOLDER_REF)
        .filter_map(|written| {
            saved
                .folder(&written.folder)
                .map(|folder| (folder.path.clone(), written.name.clone()))
        })
        .collect()
}

/// The folder and its id: `vault_dir` when its name is a vault id, or else
/// the folder renamed to the id of its name. When something else holds that
/// id, or no vault may have it, a number follows it.
fn settle_folder(root: &DataFolder, vault_dir: &Path, dir_name: &str) -> Result<(PathBuf, String)> {
    if vault_id_is_valid(dir_name) {
        return Ok((vault_dir.to_path_buf(), dir_name.to_string()));
    }
    let id = free_id(root, vault_dir, &vault_id_of(&vault_folder_name(dir_name)))?;
    let target = root.vault_dir(&id)?;
    match rename_durable(vault_dir, &target) {
        // The folder is whole under either name, and the next launch settles
        // it again when a power cut brings the old one back.
        Ok(()) | Err(RenameError::Unflushed(_)) => Ok((target, id)),
        Err(error) => Err(error.into()),
    }
}

/// `id`, or the first of `<id>-2`, `<id>-3`, … that a vault may have and
/// nothing but the vault of `vault_dir` holds.
fn free_id(root: &DataFolder, vault_dir: &Path, id: &str) -> Result<String> {
    let mut candidate = id.to_string();
    let mut number = 1u32;
    loop {
        if vault_id_is_valid(&candidate) {
            match refuse_taken(root, &candidate, Some(vault_dir)) {
                Err(UprivError::VaultNameTaken(_)) => {}
                answer => return answer.map(|()| candidate),
            }
        }
        number += 1;
        let suffix = format!("-{number}");
        let kept = utf16_prefix(id, VAULT_NAME_MAX_LEN - suffix.len());
        candidate = format!("{kept}{suffix}");
    }
}

/// Write the settings of the vault folder `dir` under `id`: the one it holds
/// with its id and a usable name, or the defaults. A file that cannot be
/// salvaged is quarantined first. If that fails the file stays untouched.
fn write_vault_settings(
    dir: &Path,
    id: &str,
    dir_name: &str,
    file: VaultSettingsFile,
) -> Result<VaultSettings> {
    let in_settings = match &file {
        VaultSettingsFile::Parsed(settings) => settings.vault.display_name.as_str(),
        _ => "",
    };
    let name = name_of_id(dir, id, in_settings, dir_name);
    let vault = NoticeVault {
        id,
        name: Some(&name),
    };
    match file {
        VaultSettingsFile::Parsed(settings) => {
            let mut settings = *settings;
            settings.vault.id = id.to_string();
            settings.vault.display_name = name;
            save_vault_settings(dir, &settings)?;
            log_event(LogLevel::Warn, "vault_settings_id_repaired", &[("id", id)]);
            Ok(settings)
        }
        VaultSettingsFile::Invalid(bytes) => {
            use crate::paths::Quarantine;
            let path = vault_settings_path(dir);
            if matches!(
                crate::paths::quarantine_corrupt_file(
                    &path,
                    FileKind::VaultSettings,
                    Some(vault),
                    &bytes
                ),
                Quarantine::Changed | Quarantine::Stays
            ) {
                return Err(UprivError::VaultSettingsInvalid {
                    path,
                    detail: "vault_settings.toml could not be moved aside".into(),
                });
            }
            let mut settings = default_recovered_settings(id.to_string(), name.clone());
            (settings.deleting, settings.importing) =
                marks_in_text(&String::from_utf8_lossy(&bytes));
            save_vault_settings(dir, &settings)?;
            note_missing(FileKind::VaultSettings, Some(vault));
            Ok(settings)
        }
        VaultSettingsFile::Absent => {
            let settings = default_recovered_settings(id.to_string(), name.clone());
            save_vault_settings(dir, &settings)?;
            note_missing(FileKind::VaultSettings, Some(vault));
            log_event(
                LogLevel::Warn,
                "file_recreated",
                &[("file", FileKind::VaultSettings.as_str()), ("id", id)],
            );
            Ok(settings)
        }
        VaultSettingsFile::TooNew | VaultSettingsFile::Unknown => {
            Err(UprivError::VaultSettingsInvalid {
                path: vault_settings_path(dir),
                detail: "vault_settings.toml did not read".into(),
            })
        }
    }
}

/// Take the vault's backups from `upriv-backups/<from>`, a folder's name, to
/// `upriv-backups/<to>` when the first is there and the second is not, or
/// holds nothing of the person's; otherwise both stay.
fn follow_backups(root: &DataFolder, dir: &Path, from: &str, to: &str) -> Result<()> {
    let (source, target) = (root.backups_folder().join(from), root.backups_dir(to)?);
    let target_is_free = !target.host_exists() || holds_nothing_of_the_persons(&target);
    if !source.host_is_dir() || !target_is_free {
        return Ok(());
    }
    MovedBackups::follow(dir, &source, &target)?;
    Ok(())
}

/// Everything that names the vault by `from` names it by `to`: its own
/// `persistence.json`, its group, the last-opened pointer, its records in
/// `state.json`, and its backups beside `.upriv` ([`follow_backups`]). Each
/// goes on its own; one that fails is logged.
fn follow_id(root: &DataFolder, dir: &Path, from: &str, to: &str) {
    let persistence = load_vault_persistence(dir).and_then(|saved| match saved {
        Some(mut saved) => {
            saved.vault_id = to.to_string();
            save_vault_persistence(dir, &saved)
        }
        None => Ok(()),
    });
    let steps = [
        persistence,
        remap_grouped_vault_id(root, from, to),
        super::rename::patch_last_opened(root, from, to).map(|_| ()),
        crate::runtime_state::move_vault_records(root, from, to).map(|_| ()),
        follow_backups(root, dir, from, to),
    ];
    crate::folder_list::session::vault_renamed(root.root(), from, to);
    let failed = steps.iter().filter(|step| step.is_err()).count();
    log_event(
        LogLevel::Warn,
        "vault_folder_adopted",
        &[
            ("id", to),
            ("from", from),
            ("failed", failed.to_string().as_str()),
        ],
    );
}
