//! Declarative settings load/save (SDD §4.2 `settings/`).
//!
//! One module per file:
//!
//! | Module | On-disk | Role |
//! |--------|---------|------|
//! | [`app_settings`] | `.upriv/app_settings.toml` | What the person chose for Upriv in this data folder (UI, passwords, logging, folder lists) |
//! | [`vault_settings`] | `.upriv/vaults/<id>/vault_settings.toml` | What the person chose for one vault (name, storage, backups, …) |
//! | [`vault_groups`] | `.upriv/vault_groups.toml` | The vault groups (list organization only) |
//!
//! Finding the data folder in use stays in [`crate::paths`]; load and save
//! call into it.

pub mod app_settings;
pub mod edit_policy;
pub mod file_notices;
pub mod list_saves;
pub mod tolerant;
pub mod too_new;
pub mod vault_groups;
pub mod vault_settings;

/// Run once when a data folder comes into use, before vaults open.
pub fn enter_data_folder(root: &crate::paths::DataFolder, switched: bool) {
    if !crate::vault::mark_data_folder_entered(root.root(), switched) {
        return;
    }
    if let Ok(home) = crate::paths::app_home_dir() {
        crate::folder_list::data_folder::clean_list(&home);
    }
    clean_folder_settings(root);
    app_settings::reconcile_devices(root);
}

fn clean_folder_settings(root: &crate::paths::DataFolder) {
    use crate::host_fs::HostFsQuery;

    app_settings::clean_app_settings(root.root());
    vault_groups::clean_groups(root);
    let vaults = root.vaults_dir();
    if !crate::host_fs::symlink_metadata(&vaults)
        .is_ok_and(|meta| !meta.file_type().is_symlink() && meta.host_is_dir())
    {
        return;
    }
    let Ok(entries) = crate::host_fs::read_dir(vaults) else {
        return;
    };
    for entry in entries.flatten() {
        if !entry
            .file_type()
            .is_ok_and(|kind| !kind.is_symlink() && kind.host_is_dir())
        {
            continue;
        }
        let dir = entry.path();
        let Some(id) = dir.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        if !crate::paths::slug_id_is_valid(id) {
            continue;
        }
        let _ = crate::session::try_with_vault_dir_lock(&dir, || {
            if !crate::vault::idle_store(&dir)
                || crate::runtime_state::vault_held_elsewhere(root, id)
            {
                return Ok(());
            }
            let path = vault_settings_path(&dir);
            tolerant::clean_toml(&path, Some(id), |settings: VaultSettings, bytes| {
                if !settings.vault.id.is_empty() && settings.vault.id != id {
                    return Ok(());
                }
                crate::paths::write_corrected(
                    &path,
                    bytes,
                    &serialize_vault_settings_toml(&settings)?,
                )
            });
            Ok(())
        });
    }
}

pub use app_settings::{
    current_password_settings, load_app_settings, load_app_settings_at, save_app_settings_at,
    save_app_settings_session, AppSettings, LoadedAppSettings, LoggingSettings, PasswordSettings,
    UiSettings,
};
pub(crate) use app_settings::{
    serialize_app_settings_toml, update_app_settings, write_missing_app_settings,
};
pub use edit_policy::{
    quiet_targets_changed, refuse_settings_save_if_busy, save_vault_settings_checked,
    SETTINGS_SAVE_QUIET_TARGETS,
};
pub use list_saves::{AppListChanges, ListsSaved, VaultListChanges};
pub use vault_groups::{
    backups_folder_ids, create_vault_group_with_sort, delete_vault_group, known_vault_ids,
    load_vault_groups, remap_grouped_vault_id, remove_vault_from_groups,
    reorder_vault_group_vaults, reorder_vault_groups, taken_vault_ids, update_vault_group,
    vault_groups_path, UpdateVaultGroupParams, VaultGroup, VaultGroupCreate, VaultGroupUpdate,
    VaultGroupsFile, VAULT_GROUPS_FILE_NAME,
};
pub(crate) use vault_settings::VAULT_SETTINGS_FILE_NAME;
pub use vault_settings::{
    load_vault_settings, save_vault_settings, serialize_vault_settings_toml, set_vault_hidden,
    vault_settings_path, VaultBackupRetention, VaultClipboardSection, VaultIdentitySection,
    VaultSettings,
};
