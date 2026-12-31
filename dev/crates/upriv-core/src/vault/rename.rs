//! Deep vault rename: display name + folder/`[vault].id` migration (vault closed).

use crate::host_fs::HostFsQuery;
use std::path::{Path, PathBuf};

use crate::error::{Result, UprivError};
use crate::logging::{log_event, LogLevel};
use crate::paths::{display_name_to_vault_id, DataFolder};
use crate::renames::{rename_durable, RenameError};
use crate::runtime_state::{hold_vault, move_vault_records, MovedRecords};
use crate::session::{
    is_vault_backup_read_at, is_vault_closing_at, is_vault_open_at, is_vault_preparing_at,
    with_vault_dir_lock, with_vault_dir_locks, with_vault_registry_lock,
};
use crate::settings::vault_settings::normalize_and_validate_display_name;
use crate::settings::{
    load_app_settings_at, load_vault_settings, remap_grouped_vault_id, save_vault_settings,
    taken_vault_ids, update_app_settings, VaultSettings,
};

use super::backup::MovedBackups;
use super::backup_folder::remove_idle_upriv_folders;
use super::persistence::{load_vault_persistence, save_vault_persistence, VaultPersistence};

/// Result of [`rename_vault`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VaultRenameResult {
    pub previous_id: String,
    pub id: String,
    pub display_name: String,
    pub id_changed: bool,
}

#[cfg(test)]
thread_local! {
    static RENAME_FAIL_AT: std::cell::Cell<Option<&'static str>> = const { std::cell::Cell::new(None) };
}

#[cfg(test)]
pub(crate) fn set_rename_fail_at(step: Option<&'static str>) {
    RENAME_FAIL_AT.with(|cell| cell.set(step));
}

fn maybe_fail(step: &'static str) -> Result<()> {
    #[cfg(not(test))]
    {
        let _ = step;
        Ok(())
    }
    #[cfg(test)]
    {
        let hit = RENAME_FAIL_AT.with(|cell| {
            if cell.get() == Some(step) {
                cell.set(None);
                true
            } else {
                false
            }
        });
        if hit {
            return Err(UprivError::VaultStoreInvalid {
                path: PathBuf::from("rename"),
                detail: format!("injected failure at {step}"),
            });
        }
        Ok(())
    }
}

fn refuse_if_busy(vault_dir: &Path) -> Result<()> {
    // Rename does no Argon2 — refuse this vault's open / mid-close / preparing
    // (open or create seed) / a copy of one of its backups. Process-wide
    // `is_unlock_in_flight` must not block a closed-vault migration of a
    // *different* vault.
    if is_vault_open_at(vault_dir)
        || is_vault_closing_at(vault_dir)
        || is_vault_preparing_at(vault_dir)
        || is_vault_backup_read_at(vault_dir)
    {
        return Err(UprivError::VaultSettingsBusy {
            target: "vault.display_name".into(),
        });
    }
    Ok(())
}

fn log_vault_renamed(previous_id: &str, id: &str, from: &str, to: &str) {
    if previous_id == id && from == to {
        return;
    }
    log_event(
        LogLevel::Info,
        "vault_renamed",
        &[
            ("previous_id", previous_id),
            ("id", id),
            ("from", from),
            ("to", to),
        ],
    );
}

fn allocate_id(root: &DataFolder, old_id: &str, display_name: &str) -> Result<String> {
    let mut existing: Vec<String> = taken_vault_ids(root)?
        .into_iter()
        .filter(|id| id.as_str() != old_id)
        .collect();
    existing.sort();
    Ok(display_name_to_vault_id(display_name, &existing))
}

pub(super) fn patch_last_opened(root: &DataFolder, old_id: &str, new_id: &str) -> Result<bool> {
    let loaded = match load_app_settings_at(root.root()) {
        Ok(loaded) => loaded,
        Err(UprivError::DataFolderNotFound(_)) => return Ok(false),
        Err(error) => return Err(error),
    };
    if loaded.settings.ui.last_opened_vault.trim() != old_id {
        return Ok(false);
    }
    update_app_settings(root.root(), |settings| {
        settings.ui.last_opened_vault = new_id.to_string();
    })?;
    Ok(true)
}

fn rollback_error(old_dir: &Path, parts: Vec<String>) -> UprivError {
    UprivError::VaultStoreInvalid {
        path: old_dir.to_path_buf(),
        detail: format!("rename rollback failed: {}", parts.join("; ")),
    }
}

struct RenameRollback<'a> {
    root: &'a DataFolder,
    old_id: &'a str,
    new_id: &'a str,
    old_dir: &'a Path,
    new_dir: &'a Path,
    prior_settings: &'a VaultSettings,
    prior_persistence: &'a Option<VaultPersistence>,
    /// The backups that went from `upriv-backups/<old>` to
    /// `upriv-backups/<new>`.
    backups: Option<MovedBackups>,
    /// What `state.json` held under the two ids.
    records: Option<MovedRecords>,
    groups_remapped: bool,
    last_opened_patched: bool,
}

/// Restore prior identity files after a failed migration. Errors are visible, not swallowed.
fn rollback_migration(ctx: RenameRollback<'_>) -> Result<()> {
    let RenameRollback {
        root,
        old_id,
        new_id,
        old_dir,
        new_dir,
        prior_settings,
        prior_persistence,
        backups,
        records,
        groups_remapped,
        last_opened_patched,
    } = ctx;
    let mut errors: Vec<String> = Vec::new();
    if last_opened_patched {
        if let Err(error) = patch_last_opened(root, new_id, old_id) {
            errors.push(format!("last_opened: {error}"));
        }
    }
    if groups_remapped {
        if let Err(error) = remap_grouped_vault_id(root, new_id, old_id) {
            errors.push(format!("groups: {error}"));
        }
    }
    if let Some(Err(error)) = records.map(|moved| moved.undo(root)) {
        errors.push(format!("records: {error}"));
    }
    if let Some(Err(error)) = backups.map(MovedBackups::undo) {
        errors.push(format!("backups: {error}"));
    }
    if new_dir.host_is_dir() {
        if let Err(error) = save_vault_settings(new_dir, prior_settings) {
            errors.push(format!("settings: {error}"));
        }
        if let Some(persistence) = prior_persistence {
            if let Err(error) = save_vault_persistence(new_dir, persistence) {
                errors.push(format!("persistence: {error}"));
            }
        }
        if let Err(error) = rename_durable(new_dir, old_dir).map_err(UprivError::from) {
            errors.push(format!("folder: {error}"));
        }
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(rollback_error(old_dir, errors))
    }
}

fn combine_migrate_and_rollback(
    old_dir: &Path,
    migrate: UprivError,
    rollback: UprivError,
) -> UprivError {
    UprivError::VaultStoreInvalid {
        path: old_dir.to_path_buf(),
        detail: format!("rename failed ({migrate}); {rollback}"),
    }
}

/// Rename a closed vault's display name; migrate folder/`id` when the slug changes.
///
/// Its folder in a backup row keeps the id it was made with while the vault
/// has a backup recorded outside the data folder. With none there, the
/// next backup makes one under the new id.
pub fn rename_vault(
    root: &DataFolder,
    old_id: &str,
    display_name: &str,
) -> Result<VaultRenameResult> {
    let old_id = old_id.trim();
    let display_name = normalize_and_validate_display_name(display_name)?;

    let old_dir = root.vault_dir(old_id)?;
    if !old_dir.host_is_dir() {
        return Err(UprivError::VaultNotFound(old_dir));
    }

    with_vault_registry_lock(|| {
        refuse_if_busy(&old_dir)?;
        super::refuse_newer_vault_files(root, &old_dir)?;
        super::delete::refuse_deleting(&old_dir)?;
        let new_id = allocate_id(root, old_id, &display_name)?;
        if new_id == old_id {
            return rename_display_name_only(root, &old_dir, old_id, &display_name, new_id);
        }

        let new_dir = root.vault_dir(&new_id)?;
        if new_dir.host_exists() {
            return Err(UprivError::VaultAlreadyExists(new_dir));
        }

        let idle = with_vault_dir_locks(&old_dir, &new_dir, || {
            refuse_if_busy(&old_dir)?;
            // Another Upriv opens the vault under neither id meanwhile.
            let _held = (hold_vault(root, old_id)?, hold_vault(root, &new_id)?);
            let prior_settings = load_vault_settings(&old_dir)?;
            if prior_settings.vault.id.trim() != old_id {
                return Err(UprivError::VaultSettingsInvalid {
                    path: crate::settings::vault_settings_path(&old_dir),
                    detail: format!(
                        "[vault].id ({}) must match directory name ({old_id})",
                        prior_settings.vault.id
                    ),
                });
            }
            let prior_persistence = load_vault_persistence(&old_dir)?;
            let prior_display = prior_settings.vault.display_name.clone();
            super::plain::ensure_no_leftover(root, old_id)?;

            let mut next_settings = prior_settings.clone();
            next_settings.vault.id = new_id.clone();
            next_settings.vault.display_name = display_name.clone();
            let folder_id = prior_persistence
                .as_ref()
                .and_then(|saved| saved.backup_folder_id.clone())
                .unwrap_or_else(|| old_id.to_string());
            let outside = prior_persistence
                .as_ref()
                .is_some_and(|saved| !saved.backup_folders.is_empty());
            if !outside {
                next_settings.backup.devices.forget_row_ids();
            }

            let renamed = match rename_durable(&old_dir, &new_dir) {
                Ok(()) => Ok(()),
                // Undone below with the rest.
                Err(RenameError::Unflushed(error)) => Err(error),
                Err(error) if error.is_name_taken() => {
                    return Err(UprivError::VaultAlreadyExists(new_dir.clone()));
                }
                Err(error) => return Err(error.into()),
            };

            let mut backups = None;
            let mut records = None;
            let mut groups_remapped = false;
            let mut last_opened_patched = false;
            let migrated: Result<()> = (|| {
                renamed?;
                let (from, to) = (root.backups_dir(old_id)?, root.backups_dir(&new_id)?);
                backups = Some(MovedBackups::follow(&new_dir, &from, &to)?);
                maybe_fail("after_backups")?;
                records = move_vault_records(root, old_id, &new_id)?;
                if let Some(mut persistence) = prior_persistence.clone() {
                    persistence.vault_id = new_id.clone();
                    persistence.display_name = display_name.clone();
                    if !outside {
                        persistence.backup_folder_id = None;
                    }
                    save_vault_persistence(&new_dir, &persistence)?;
                } else if let Some(mut persistence) = load_vault_persistence(&new_dir)? {
                    persistence.vault_id = new_id.clone();
                    persistence.display_name = display_name.clone();
                    save_vault_persistence(&new_dir, &persistence)?;
                }
                remap_grouped_vault_id(root, old_id, &new_id)?;
                groups_remapped = true;
                maybe_fail("after_groups")?;
                last_opened_patched = patch_last_opened(root, old_id, &new_id)?;
                // Last: until the settings hold the new id, the next listing after
                // a crash finishes the rename.
                save_vault_settings(&new_dir, &next_settings)
            })();

            if let Err(error) = migrated {
                return match rollback_migration(RenameRollback {
                    root,
                    old_id,
                    new_id: &new_id,
                    old_dir: &old_dir,
                    new_dir: &new_dir,
                    prior_settings: &prior_settings,
                    prior_persistence: &prior_persistence,
                    backups,
                    records,
                    groups_remapped,
                    last_opened_patched,
                }) {
                    Ok(()) => Err(error),
                    Err(rollback) => Err(combine_migrate_and_rollback(&old_dir, error, rollback)),
                };
            }
            super::persistence::move_skipped_hash(&old_dir, &new_dir);
            crate::folder_list::session::vault_renamed(root.root(), old_id, &new_id);
            log_vault_renamed(old_id, &new_id, &prior_display, &display_name);
            Ok((!outside).then_some((prior_settings.backup.devices, folder_id)))
        })?;
        if let Some((rows, folder_id)) = idle {
            remove_idle_upriv_folders(&rows, &folder_id);
        }

        Ok(VaultRenameResult {
            previous_id: old_id.to_string(),
            id: new_id,
            display_name: display_name.clone(),
            id_changed: true,
        })
    })
}

fn rename_display_name_only(
    root: &DataFolder,
    old_dir: &PathBuf,
    old_id: &str,
    display_name: &str,
    new_id: String,
) -> Result<VaultRenameResult> {
    with_vault_dir_lock(old_dir, || {
        refuse_if_busy(old_dir)?;
        let _held = hold_vault(root, old_id)?;
        let mut settings = load_vault_settings(old_dir)?;
        if settings.vault.id.trim() != old_id {
            return Err(UprivError::VaultSettingsInvalid {
                path: crate::settings::vault_settings_path(old_dir),
                detail: format!(
                    "[vault].id ({}) must match directory name ({old_id})",
                    settings.vault.id
                ),
            });
        }
        if settings.vault.display_name == display_name {
            return Ok(VaultRenameResult {
                previous_id: old_id.to_string(),
                id: new_id.clone(),
                display_name: display_name.to_string(),
                id_changed: false,
            });
        }
        let prior_display = settings.vault.display_name.clone();
        super::plain::ensure_no_leftover(root, old_id)?;
        settings.vault.display_name = display_name.to_string();
        save_vault_settings(old_dir, &settings)?;
        if let Some(mut persistence) = load_vault_persistence(old_dir)? {
            persistence.display_name = display_name.to_string();
            save_vault_persistence(old_dir, &persistence)?;
        }
        log_vault_renamed(old_id, old_id, &prior_display, display_name);
        Ok(VaultRenameResult {
            previous_id: old_id.to_string(),
            id: new_id,
            display_name: display_name.to_string(),
            id_changed: false,
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host_fs::HostFsQuery;
    use crate::runtime_state::{load_runtime_state, PlainRecord, RecordedSession};
    use crate::session::PreparingGuard;
    use crate::settings::{create_vault_group_with_sort, load_vault_groups};
    use crate::test_support::{data_folder_with, VaultSpec, FAST_KDF};
    use crate::vault::{close_vault, create_vault, open_vault};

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

    #[test]
    fn rename_updates_display_name_when_slug_unchanged() {
        let (_tmp, root) = data_folder_with(&[VaultSpec::encrypted("notes", "Notes", 1)]);
        let result = rename_vault(&root, "notes", "NOTES").expect("rename");
        assert!(!result.id_changed);
        assert_eq!(result.id, "notes");
        assert_eq!(result.display_name, "NOTES");
        let settings = load_vault_settings(root.vault_dir("notes").unwrap()).unwrap();
        assert_eq!(settings.vault.display_name, "NOTES");
        assert_eq!(settings.vault.id, "notes");
    }

    #[test]
    fn rename_slug_matches_typescript_for_non_nfd_letters() {
        let (_tmp, root) = data_folder_with(&[VaultSpec::encrypted("notes", "Notes", 1)]);
        let result = rename_vault(&root, "notes", "Øresund").expect("rename");
        assert_eq!(result.id, "resund");
        assert!(root.vault_dir("resund").unwrap().host_is_dir());
        assert!(!root.vault_dir("oresund").unwrap().host_exists());

        let again = rename_vault(&root, "resund", "Øresund").expect("same title");
        assert!(!again.id_changed);
        assert_eq!(again.id, "resund");
    }

    #[test]
    fn a_skipped_seal_moves_only_after_a_successful_rename() {
        use crate::vault::persistence::{remember_skipped_hash, skipped_hash};
        let (_tmp, root) = data_folder_with(&[VaultSpec::encrypted("notes", "Notes", 1)]);
        let old = root.vault_dir("notes").unwrap();
        let new = root.vault_dir("work-docs").unwrap();
        remember_skipped_hash(&old, "sealed".into());
        set_rename_fail_at(Some("after_groups"));
        assert!(rename_vault(&root, "notes", "Work Docs").is_err());
        assert_eq!(skipped_hash(&old).as_deref(), Some("sealed"));
        assert_eq!(skipped_hash(&new), None);
        rename_vault(&root, "notes", "Work Docs").unwrap();
        assert_eq!(skipped_hash(&old), None);
        assert_eq!(skipped_hash(&new).as_deref(), Some("sealed"));
    }

    #[test]
    fn rename_migrates_folder_and_groups() {
        let (_tmp, root) = data_folder_with(&[
            VaultSpec::encrypted("notes", "Notes", 1),
            VaultSpec::encrypted("other", "Other", 2),
        ]);
        create_vault_group_with_sort(
            &root,
            "work",
            "Work",
            &["notes".into(), "other".into()],
            None,
            None,
            false,
        )
        .expect("group");

        let result = rename_vault(&root, "notes", "Work Docs").expect("rename");
        assert!(result.id_changed);
        assert_eq!(result.previous_id, "notes");
        assert_eq!(result.id, "work-docs");
        assert!(!root.vault_dir("notes").unwrap().host_exists());
        assert!(root.vault_dir("work-docs").unwrap().host_is_dir());
        let settings = load_vault_settings(root.vault_dir("work-docs").unwrap()).unwrap();
        assert_eq!(settings.vault.id, "work-docs");
        assert_eq!(settings.vault.display_name, "Work Docs");

        let known = crate::settings::known_vault_ids(&root).unwrap();
        let groups = load_vault_groups(&root, &known).unwrap();
        let work = groups.iter().find(|g| g.id == "work").unwrap();
        assert_eq!(work.vaults, vec!["work-docs", "other"]);
    }

    #[test]
    fn the_backups_beside_the_data_folder_follow_the_new_id() {
        let (_tmp, root) = data_folder_with(&[VaultSpec::encrypted("notes", "Notes", 1)]);
        let old = root.backups_dir("notes").unwrap();
        crate::host_fs::create_dir_all(old.join("saves")).unwrap();
        crate::host_fs::write(old.join("saves/kept.zip"), "zip").unwrap();

        set_rename_fail_at(Some("after_backups"));
        assert!(rename_vault(&root, "notes", "Work Docs").is_err());
        assert!(old.join("saves/kept.zip").host_is_file());
        assert!(!root.backups_dir("work-docs").unwrap().host_exists());

        rename_vault(&root, "notes", "Work Docs").unwrap();
        assert!(!old.host_exists());
        let new = root.backups_dir("work-docs").unwrap();
        assert_eq!(
            crate::host_fs::read(new.join("saves/kept.zip")).unwrap(),
            b"zip"
        );
    }

    /// `upriv-backups/<id>/` can hold the backups of another vault of the same
    /// id: a row of another data folder that leads here, or files put there
    /// by hand. A rename takes only this vault's.
    #[test]
    fn a_rename_leaves_another_vaults_backups_under_the_old_id() {
        let close_notes = |root: &DataFolder| {
            create_vault(
                root,
                sample_settings("notes", "Notes"),
                b"pass-word-ok",
                FAST_KDF,
            )
            .unwrap();
            open_vault(root, "notes", b"pass-word-ok").unwrap();
            close_vault(root, "notes").unwrap();
            let listed = crate::vault::list_backups(root, "notes").unwrap();
            listed[0].path.clone()
        };
        let (_a, other) = data_folder_with(&[]);
        let theirs = close_notes(&other);
        let (_b, root) = data_folder_with(&[]);
        let ours = close_notes(&root);
        let old = root.backups_dir("notes").unwrap();
        crate::host_fs::create_dir_all(old.join("saves")).unwrap();
        crate::host_fs::copy(&ours, old.join("saves/Ours.zip")).unwrap();
        crate::host_fs::copy(&theirs, old.join("rotating/Theirs.zip")).unwrap();

        set_rename_fail_at(Some("after_backups"));
        assert!(rename_vault(&root, "notes", "Work").is_err());
        assert!(ours.host_is_file() && old.join("saves/Ours.zip").host_is_file());
        assert!(!root.backups_dir("work").unwrap().host_exists());

        rename_vault(&root, "notes", "Work").unwrap();
        let new = root.backups_dir("work").unwrap();
        let rotating = new.join("rotating");
        assert!(rotating.join(ours.file_name().unwrap()).host_is_file());
        assert!(crate::paths::ROTATING_README.is_in(&rotating));
        assert!(new.join("saves/Ours.zip").host_is_file());
        let left = |dir: &Path| -> Vec<_> {
            let entries = crate::host_fs::read_dir(dir).unwrap().flatten();
            let mut names: Vec<_> = entries.map(|entry| entry.file_name()).collect();
            names.sort();
            names
        };
        assert_eq!(left(&old), ["rotating"], "the empty `saves/` goes");
        assert_eq!(left(&old.join("rotating")), ["README.md", "Theirs.zip"]);
        assert_eq!(crate::vault::list_backups(&root, "work").unwrap().len(), 2);
    }

    /// A vault keeps the folder of its own row through a rename while its
    /// backups are there. With none, the empty folder goes and the next
    /// backup makes one under the new id.
    #[test]
    fn a_row_folder_keeps_its_name_only_while_it_holds_backups() {
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = data_folder_with(&[]);
        let mut settings = sample_settings("notes", "Notes");
        crate::test_support::backup_rows(&mut settings, &[drive.path()]);
        settings.backup.skip_unchanged = false;
        create_vault(&root, settings, b"pass-word-ok", FAST_KDF).unwrap();
        let close = |id: &str| {
            open_vault(&root, id, b"pass-word-ok").unwrap();
            let closed = close_vault(&root, id).unwrap();
            assert_eq!(closed.backup_switched, None);
            closed.backup_folder.unwrap()
        };
        let first = drive.path().join("upriv-notes-backups");
        assert_eq!(close("notes"), first.display().to_string());
        rename_vault(&root, "notes", "Work").unwrap();
        assert_eq!(close("work"), first.display().to_string());

        let listed = crate::vault::list_backups(&root, "work").unwrap();
        let keys: Vec<String> = listed.into_iter().map(|entry| entry.key).collect();
        let job = crate::test_support::test_job_id();
        crate::vault::delete_backups(&root, "work", &keys, false, &job).unwrap();
        rename_vault(&root, "work", "Travel").unwrap();
        assert!(!first.host_exists());
        let next = drive.path().join("upriv-travel-backups");
        assert_eq!(close("travel"), next.display().to_string());
    }

    #[test]
    fn a_new_id_skips_backups_another_vault_left() {
        let (_tmp, root) = data_folder_with(&[VaultSpec::encrypted("notes", "Notes", 1)]);
        let left = root.backups_dir("work-docs").unwrap().join("rotating");
        crate::host_fs::create_dir_all(&left).unwrap();
        crate::host_fs::write(left.join("theirs.zip"), "zip").unwrap();
        let result = rename_vault(&root, "notes", "Work Docs").unwrap();
        assert_eq!(result.id, "work-docs-2");
        assert_eq!(
            crate::host_fs::read(left.join("theirs.zip")).unwrap(),
            b"zip"
        );
    }

    /// The folder picked for this run belongs to the vault: a new vault that
    /// takes the id of a renamed or deleted one starts with none.
    #[test]
    fn the_folder_picked_for_this_run_follows_the_vault() {
        use crate::folder_list::session::{list_pick, Member, Pick};
        use crate::folder_list::ListKind::BackupFolder;
        let (_tmp, root) = data_folder_with(&[VaultSpec::encrypted("notes", "Notes", 1)]);
        let order = ["inherit", "default"].map(|choice| Member::Fixed(choice.into()));
        let pick = Pick {
            choice: order[1].clone(),
            order: order.to_vec(),
            path: None,
        };
        let picked = |id: &str| list_pick(root.root(), BackupFolder, Some(id), None);
        list_pick(root.root(), BackupFolder, Some("notes"), Some(pick.clone()));
        rename_vault(&root, "notes", "Diary").unwrap();
        assert_eq!((picked("notes"), picked("diary")), (None, Some(pick)));
        let choice = crate::settings::vault_settings::VaultDeletingSection {
            overwrite: crate::DeleteMode::None,
            outside_backups: false,
            identity: None,
        };
        let job = crate::test_support::test_job_id();
        crate::vault::delete_vault(&root, "diary", choice, false, &job).unwrap();
        assert_eq!(picked("diary"), None);
    }

    #[test]
    fn rename_collapses_internal_whitespace() {
        let (_tmp, root) = data_folder_with(&[VaultSpec::encrypted("notes", "Notes", 1)]);
        let result = rename_vault(&root, "notes", "Work    Docs").expect("rename");
        assert_eq!(result.display_name, "Work Docs");
        assert_eq!(result.id, "work-docs");
        let settings = load_vault_settings(root.vault_dir("work-docs").unwrap()).unwrap();
        assert_eq!(settings.vault.display_name, "Work Docs");
    }

    #[test]
    fn rename_collision_gets_suffix() {
        let (_tmp, root) = data_folder_with(&[
            VaultSpec::encrypted("notes", "Notes", 1),
            VaultSpec::encrypted("work-docs", "Work Docs", 2),
        ]);
        let result = rename_vault(&root, "notes", "Work Docs").expect("rename");
        assert_eq!(result.id, "work-docs-2");
    }

    #[test]
    fn rename_refuses_when_open() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .expect("create");
        open_vault(&root, "notes", b"pass-word-ok").expect("open");
        let err = rename_vault(&root, "notes", "Renamed").unwrap_err();
        assert!(matches!(err, UprivError::VaultSettingsBusy { .. }));
        close_vault(&root, "notes").expect("close");
    }

    #[test]
    fn rename_refuses_when_preparing() {
        let (_tmp, root) = data_folder_with(&[VaultSpec::encrypted("notes", "Notes", 1)]);
        let dir = root.vault_dir("notes").unwrap();
        let _preparing = PreparingGuard::enter(&dir);
        let err = rename_vault(&root, "notes", "Renamed").unwrap_err();
        assert!(matches!(err, UprivError::VaultSettingsBusy { .. }));
    }

    #[test]
    fn rename_display_name_only_refuses_when_open_inside_lock() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .expect("create");
        open_vault(&root, "notes", b"pass-word-ok").expect("open");
        // Same slug path ("Notes" → "NOTES") must also refuse while open.
        let err = rename_vault(&root, "notes", "NOTES").unwrap_err();
        assert!(matches!(err, UprivError::VaultSettingsBusy { .. }));
        close_vault(&root, "notes").expect("close");
    }

    #[test]
    fn rename_refuses_windows_reserved_display_name() {
        let (_tmp, root) = data_folder_with(&[VaultSpec::encrypted("notes", "Notes", 1)]);
        let err = rename_vault(&root, "notes", "CON").unwrap_err();
        assert!(matches!(err, UprivError::VaultSettingsInvalid { .. }));
        assert!(root.vault_dir("notes").unwrap().host_is_dir());
    }

    #[cfg(unix)]
    #[test]
    fn a_new_name_that_may_not_be_on_the_disk_is_undone() {
        let (_tmp, root) = data_folder_with(&[VaultSpec::encrypted("notes", "Notes", 1)]);
        let backups = root.backups_dir("notes").unwrap();
        crate::host_fs::create_dir_all(backups.join("saves")).unwrap();
        crate::host_fs::write(backups.join("saves/kept.zip"), "zip").unwrap();
        // The folder of the vaults, then the one of their backups.
        for folder in [root.vaults_dir(), root.backups_folder()] {
            crate::paths::fail_next_name_flush_of(&folder);
            assert!(rename_vault(&root, "notes", "Work Docs").is_err());
            assert!(root.vault_dir("notes").unwrap().host_is_dir());
            assert!(!root.vault_dir("work-docs").unwrap().host_exists());
            assert!(backups.join("saves/kept.zip").host_is_file());
            let settings = load_vault_settings(root.vault_dir("notes").unwrap()).unwrap();
            assert_eq!(settings.vault.display_name, "Notes");
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_vault_is_renamed_in_a_folder_with_plain_renames_only() {
        let (_tmp, root) = data_folder_with(&[
            VaultSpec::encrypted("notes", "Notes", 1),
            VaultSpec::encrypted("work-docs", "Other", 2),
        ]);
        crate::host_fs::with_plain_renames_only(|| {
            rename_vault(&root, "notes", "Work Docs").unwrap();
        });
        assert!(!root.vault_dir("notes").unwrap().host_exists());
        for id in ["work-docs", "work-docs-2"] {
            assert!(root.vault_dir(id).unwrap().host_is_dir(), "{id}");
        }
    }

    /// The entry of a vault whose last session ended with a crash, and whose
    /// readable files are on record on another computer.
    fn crashed_with_plain_text_elsewhere(root: &DataFolder, id: &str) {
        crate::runtime_state::mark_session_open(root, id, None).unwrap();
        let laptop = crate::device::DeviceId::from_machine_id(b"laptop");
        let record = PlainRecord {
            device: laptop.as_str().to_string(),
            ..PlainRecord::written_here(
                "/media/usb/upriv-unlocked/Notes".into(),
                false,
                format!("token of {id}"),
                "0123456789abcdef0123456789abcdef".into(),
            )
        };
        crate::runtime_state::adopt_plain_record(root, id, record).unwrap();
    }

    fn recorded_open(root: &DataFolder) -> Vec<String> {
        let vaults = load_runtime_state(root).unwrap().vaults;
        vaults
            .into_iter()
            .filter(|(_, entry)| entry.session == RecordedSession::Open)
            .map(|(id, _)| id)
            .collect()
    }

    fn records_of(root: &DataFolder, id: &str) -> Vec<String> {
        let records = crate::runtime_state::plain_records(root, id).unwrap();
        records.into_iter().map(|record| record.token).collect()
    }

    #[test]
    fn a_rename_takes_the_open_session_and_the_records_of_readable_files_along() {
        let (_tmp, root) = data_folder_with(&[VaultSpec::encrypted("notes", "Notes", 1)]);
        crashed_with_plain_text_elsewhere(&root, "notes");
        rename_vault(&root, "notes", "Work").unwrap();
        assert_eq!(records_of(&root, "work"), ["token of notes"]);
        assert_eq!(records_of(&root, "notes"), [""; 0]);
        assert_eq!(recorded_open(&root), ["work"]);

        let deleted = crate::vault::plain::refuse_if_elsewhere(&root, "work");
        assert!(matches!(
            deleted,
            Err(UprivError::VaultPlainElsewhere { .. })
        ));
    }

    /// Records under the new id are of a vault that is gone from the data
    /// folder: the readable files they name are not forgotten.
    #[test]
    fn a_rename_drops_no_record_under_the_new_id() {
        let (_tmp, root) = data_folder_with(&[VaultSpec::encrypted("notes", "Notes", 1)]);
        crashed_with_plain_text_elsewhere(&root, "notes");
        crashed_with_plain_text_elsewhere(&root, "work");
        rename_vault(&root, "notes", "Work").unwrap();
        assert_eq!(
            records_of(&root, "work"),
            ["token of notes", "token of work"]
        );
    }

    #[test]
    fn an_undone_rename_brings_the_records_back() {
        let (_tmp, root) = data_folder_with(&[VaultSpec::encrypted("notes", "Notes", 1)]);
        crashed_with_plain_text_elsewhere(&root, "notes");
        set_rename_fail_at(Some("after_groups"));
        assert!(rename_vault(&root, "notes", "Work").is_err());
        assert_eq!(records_of(&root, "notes"), ["token of notes"]);
        assert_eq!(recorded_open(&root), ["notes"]);
    }

    #[test]
    fn an_undone_rename_keeps_the_records_of_both_ids_apart() {
        let (_tmp, root) = data_folder_with(&[VaultSpec::encrypted("notes", "Notes", 1)]);
        crashed_with_plain_text_elsewhere(&root, "notes");
        crashed_with_plain_text_elsewhere(&root, "work");
        set_rename_fail_at(Some("after_groups"));
        assert!(rename_vault(&root, "notes", "Work").is_err());
        assert_eq!(records_of(&root, "notes"), ["token of notes"]);
        assert_eq!(records_of(&root, "work"), ["token of work"]);
    }

    #[test]
    fn injected_failure_after_groups_rolls_back_through_rename_vault() {
        let (_tmp, root) = data_folder_with(&[
            VaultSpec::encrypted("notes", "Notes", 1),
            VaultSpec::encrypted("other", "Other", 2),
        ]);
        create_vault_group_with_sort(
            &root,
            "work",
            "Work",
            &["notes".into(), "other".into()],
            None,
            None,
            false,
        )
        .expect("group");

        set_rename_fail_at(Some("after_groups"));
        let err = rename_vault(&root, "notes", "Work Docs").unwrap_err();
        assert!(matches!(err, UprivError::VaultStoreInvalid { .. }));
        assert!(root.vault_dir("notes").unwrap().host_is_dir());
        assert!(!root.vault_dir("work-docs").unwrap().host_exists());
        let settings = load_vault_settings(root.vault_dir("notes").unwrap()).unwrap();
        assert_eq!(settings.vault.id, "notes");
        assert_eq!(settings.vault.display_name, "Notes");
        let known = crate::settings::known_vault_ids(&root).unwrap();
        let groups = load_vault_groups(&root, &known).unwrap();
        let work = groups.iter().find(|g| g.id == "work").unwrap();
        assert_eq!(work.vaults, vec!["notes", "other"]);
    }

    #[test]
    fn rollback_restores_the_settings_id_after_groups_failure_simulation() {
        let (_tmp, root) = data_folder_with(&[VaultSpec::encrypted("notes", "Notes", 1)]);
        let old_dir = root.vault_dir("notes").unwrap();
        let new_dir = root.vault_dir("work-docs").unwrap();
        let prior = load_vault_settings(&old_dir).unwrap();
        crate::host_fs::replace_unflushed(&old_dir, &new_dir).unwrap();
        let mut broken = prior.clone();
        broken.vault.id = "work-docs".into();
        broken.vault.display_name = "Work Docs".into();
        save_vault_settings(&new_dir, &broken).unwrap();

        rollback_migration(RenameRollback {
            root: &root,
            old_id: "notes",
            new_id: "work-docs",
            old_dir: &old_dir,
            new_dir: &new_dir,
            prior_settings: &prior,
            prior_persistence: &None,
            backups: None,
            records: None,
            groups_remapped: false,
            last_opened_patched: false,
        })
        .expect("rollback");

        assert!(old_dir.host_is_dir());
        assert!(!new_dir.host_exists());
        let restored = load_vault_settings(&old_dir).unwrap();
        assert_eq!(restored.vault.id, "notes");
        assert_eq!(restored.vault.display_name, "Notes");
    }
}
