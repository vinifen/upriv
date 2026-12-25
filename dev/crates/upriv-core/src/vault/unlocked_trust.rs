//! Sealed per-device trust for unlocked-folder destinations (`VaultIndex::unlocked_folders`).
//!
//! `config.toml` and `settings.toml` are unauthenticated, so an edit outside
//! Upriv could enable an encrypted vault's unlocked folder or point an
//! unlocked folder at a cloud-synced directory. This module compares the
//! resolved destination against what is sealed inside the encrypted index:
//!
//! - **Automatic prune (shrink only):** paths removed from this device's lists
//!   and a `when_encrypted` switch turned off are pruned from this device's
//!   sealed entry on open/attach. Remote bindings are pruned only by group identity.
//! - **Explicit approval (grow only):** turning `when_encrypted` on or trusting a
//!   new destination path requires either vault creation, an authenticated
//!   Storage change to plain text, or explicit confirmation after unlock.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use serde::Serialize;

use crate::config::{load_app_settings_at, VaultConfig};
use crate::device::{this_device, ThisDevice};
use crate::folder_list::unlocked::{
    self, encrypted_folder_on, AppUnlockedFolders, UnlockedPlace, VaultUnlockedFolder,
};
use crate::paths::DataFolder;
use crate::store::{TrustedUnlockedFolders, VaultIndex};

use super::plain::PlainFolderClass;

/// Destination waiting for the user's explicit confirmation after unlock
/// before Upriv mounts it or writes plain-text files into it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnlockedFolderConfirm {
    pub path: String,
    pub class: PlainFolderClass,
}

/// Moving the data folder preserves Beside. Explicit destinations bind the
/// effective container to a particular list and lifetime of that group.
fn place_trust_key(
    entry: &TrustedUnlockedFolders,
    data_folder: &Path,
    place: &UnlockedPlace,
) -> String {
    use hmac::{Hmac, KeyInit, Mac};
    let (scope, membership) = match place {
        UnlockedPlace::Beside => return "beside_data_folder".into(),
        UnlockedPlace::AppRow(_, id) => (b'A', id),
        UnlockedPlace::VaultRow(_, id) => (b'V', id),
    };
    let mut mac =
        Hmac::<sha2::Sha256>::new_from_slice(&entry.key).expect("HMAC accepts any key length");
    mac.update(b"upriv/unlocked-folder/v1");
    mac.update(&[scope]);
    mac.update(membership.unwrap_or_default().as_bytes());
    mac.update(place.container(data_folder).as_os_str().as_encoded_bytes());
    let tag: String = mac
        .finalize()
        .into_bytes()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    format!(
        "{}:{}:{tag}",
        char::from(scope),
        membership.unwrap_or_default()
    )
}

/// Every unlocked-folder trust key currently configured for `device` across
/// `app` and `vault` (selected place plus failover chain).
fn configured_trust_keys(
    entry: &TrustedUnlockedFolders,
    data_folder: &Path,
    app: &AppUnlockedFolders,
    vault: &VaultUnlockedFolder,
    device: &ThisDevice,
) -> BTreeSet<String> {
    let mut keys = BTreeSet::new();
    if let Some(selected) = unlocked::selected_place(app, vault, device) {
        keys.insert(place_trust_key(entry, data_folder, &selected));
    }
    for place in unlocked::chain(app, vault, device) {
        keys.insert(place_trust_key(entry, data_folder, &place));
    }
    keys
}

/// Initial sealed trust map for a brand-new vault created on this device.
pub(crate) fn initial_trust_on_create(
    root: &DataFolder,
    config: &VaultConfig,
) -> BTreeMap<String, TrustedUnlockedFolders> {
    let app = load_app_settings_at(root.root())
        .map(|loaded| loaded.settings.unlocked_folders)
        .unwrap_or_default();
    let device = this_device();
    let encrypted = encrypted_folder_on(&app, &config.unlocked_folder);
    let mut entry = TrustedUnlockedFolders::default();
    entry.encrypted = encrypted;
    entry.paths = configured_trust_keys(&entry, root.root(), &app, &config.unlocked_folder, device);
    let mut map = BTreeMap::new();
    if !entry.is_empty() {
        map.insert(device.record_key(), entry);
    }
    map
}

/// Approve this device's currently configured destination paths when the user
/// switches a closed vault to `plain_text` with their password (the Storage
/// screen already displayed the destination folder before the password).
pub(crate) fn approve_current_plain(
    root: &DataFolder,
    index: &mut VaultIndex,
    config: &VaultConfig,
) {
    let app = load_app_settings_at(root.root())
        .map(|loaded| loaded.settings.unlocked_folders)
        .unwrap_or_default();
    let device = this_device();
    let entry = index
        .unlocked_folders
        .entry(device.record_key())
        .or_default();
    let paths = configured_trust_keys(entry, root.root(), &app, &config.unlocked_folder, device);
    entry.paths.extend(paths);
}

/// The group UUID is safe to compare without expanding another account's
/// path. A public group can only invalidate a sealed binding.
fn prune_removed_groups(
    index: &mut VaultIndex,
    app: &AppUnlockedFolders,
    vault: &VaultUnlockedFolder,
    here: &str,
) -> bool {
    let mut changed = false;
    index.unlocked_folders.retain(|device, entry| {
        if device == here {
            return true;
        }
        let Some(id) = crate::device::DeviceId::parse(device) else {
            return true;
        };
        let before = entry.paths.len();
        entry.paths.retain(|binding| {
            if binding == "beside_data_folder" {
                return true;
            }
            let mut parts = binding.split(':');
            let expected = match parts.next() {
                Some("A") => app.devices.group(&id).and_then(|g| g.membership),
                Some("V") => vault.devices.group(&id).and_then(|g| g.membership),
                _ => None,
            };
            expected.is_some()
                && parts.next().and_then(|s| uuid::Uuid::parse_str(s).ok()) == expected
        });
        changed |= before != entry.paths.len();
        before == 0 || !entry.paths.is_empty()
    });
    changed
}

/// Only explicit approval adds trust. Return whether the index needs sealing.
pub(crate) fn prune_for_this_device(
    root: &DataFolder,
    index: &mut VaultIndex,
    app: &AppUnlockedFolders,
    vault: &VaultUnlockedFolder,
) -> bool {
    let device = this_device();
    let device_key = device.record_key();
    let remote_changed = prune_removed_groups(index, app, vault, &device_key);
    let Some(entry) = index.unlocked_folders.get_mut(&device_key) else {
        return remote_changed;
    };
    let configured = configured_trust_keys(entry, root.root(), app, vault, device);
    let before = entry.clone();
    entry.paths.retain(|key| configured.contains(key));
    if !encrypted_folder_on(app, vault) {
        entry.encrypted = false;
    }
    let empty = entry.is_empty();
    let changed = *entry != before;
    if empty {
        index.unlocked_folders.remove(&device_key);
        return true;
    }
    changed || remote_changed
}

/// True when `place` AND the encrypted-folder mount switch are approved in
/// `index` for this device, or when the vault does not ask for new or changed
/// folders on any device (`VaultIndex::confirm_changes` off).
pub(crate) fn is_encrypted_place_trusted(
    root: &DataFolder,
    index: &VaultIndex,
    place: &UnlockedPlace,
) -> bool {
    if !index.confirm_changes {
        return true;
    }
    index
        .unlocked_folders
        .get(&this_device().record_key())
        .is_some_and(|entry| {
            entry.encrypted
                && entry
                    .paths
                    .contains(&place_trust_key(entry, root.root(), place))
        })
}

/// True when `place` is approved in `index` for plain-text extraction on this
/// device, or when the vault does not ask for new or changed folders on any
/// device (`VaultIndex::confirm_changes` off).
pub(crate) fn is_plain_place_trusted(
    root: &DataFolder,
    index: &VaultIndex,
    place: &UnlockedPlace,
) -> bool {
    if !index.confirm_changes {
        return true;
    }
    index
        .unlocked_folders
        .get(&this_device().record_key())
        .is_some_and(|entry| {
            entry
                .paths
                .contains(&place_trust_key(entry, root.root(), place))
        })
}

/// Keep `config.toml`'s `[unlocked_folder] confirm_changes` copy aligned with
/// the sealed `VaultIndex::confirm_changes`. The sealed index always wins; an
/// external edit to `config.toml` cannot turn confirmation off.
pub(crate) fn sync_confirm_copy(vault_dir: &Path, config: &mut VaultConfig, index: &VaultIndex) {
    if config.unlocked_folder.confirm_changes != index.confirm_changes {
        config.unlocked_folder.confirm_changes = index.confirm_changes;
        let _ = crate::config::save_vault_config(vault_dir, config);
    }
}

/// Record explicit user approval of `place` (and optionally `encrypted = true`
/// and/or vault-wide `trust_always = true`) inside `index`.
pub(crate) fn approve_place(
    root: &DataFolder,
    index: &mut VaultIndex,
    place: &UnlockedPlace,
    encrypted: bool,
    trust_always: bool,
) {
    let entry = index
        .unlocked_folders
        .entry(this_device().record_key())
        .or_default();
    if encrypted {
        entry.encrypted = true;
    }
    entry
        .paths
        .insert(place_trust_key(entry, root.root(), place));
    if trust_always {
        index.confirm_changes = false;
    }
}

/// Clear `encrypted` approval for this device (e.g. on reject or storage reset).
/// Returns `true` when `index.unlocked_folders` changed.
pub(crate) fn clear_encrypted_trust(index: &mut VaultIndex) -> bool {
    let device_key = this_device().record_key();
    let Some(entry) = index.unlocked_folders.get_mut(&device_key) else {
        return false;
    };
    if !entry.encrypted {
        return false;
    }
    entry.encrypted = false;
    if entry.is_empty() {
        index.unlocked_folders.remove(&device_key);
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{
        load_app_settings_at, load_vault_config, save_vault_config, serialize_settings_toml_str,
    };
    use crate::folder_list::model::{DeviceGroup, Row};
    use crate::folder_list::unlocked::{AppUnlockedChoice, EncryptedSwitch};
    use crate::folder_list::Selection;
    use crate::host_fs::HostFsQuery;
    use crate::store::{open_store, VaultPlainFiles, VaultStorage, VaultStorageMode};
    use crate::test_support::FAST_KDF;
    use crate::test_support::{data_folder_with, test_job_id};
    use crate::vault::{
        attach_unlocked_folder, attach_unlocked_folder_with_decision, close_vault, create_vault,
        open_vault, AttachAnswer, AttachDecision,
    };

    fn sample_config(id: &str, mode: VaultStorageMode) -> VaultConfig {
        let mut config: VaultConfig = toml::from_str(&format!(
            r#"
[vault]
id = "{id}"
display_name = "Notes"
order = 1
[storage]
mode = "encrypted"
"#
        ))
        .expect("config");
        config.storage = VaultStorage {
            mode,
            plain_files: VaultPlainFiles::Whole,
        };
        config
    }

    fn set_app_beside(root: &DataFolder, when_encrypted: bool) {
        let mut app = load_app_settings_at(root.root()).unwrap();
        app.settings.unlocked_folders.when_encrypted = when_encrypted;
        app.settings.unlocked_folders.devices.select_here(
            this_device(),
            Selection::Fixed(AppUnlockedChoice::BesideDataFolder),
        );
        let raw = serialize_settings_toml_str(&app.settings).unwrap();
        crate::host_fs::write(root.settings_path(), raw.as_bytes()).unwrap();
    }

    fn set_app_row(root: &DataFolder, path: &Path, when_encrypted: bool) {
        let mut app = load_app_settings_at(root.root()).unwrap();
        app.settings.unlocked_folders.when_encrypted = when_encrypted;
        let device = this_device();
        let id = device.id.clone().expect("test device id");
        app.settings.unlocked_folders.devices.0.insert(
            id,
            DeviceGroup {
                selected: Selection::Row(1),
                next_number: 2,
                rows: vec![Row {
                    number: 1,
                    name: "Target".into(),
                    path: path.display().to_string(),
                }],
                ..DeviceGroup::for_device(device)
            },
        );
        let raw = serialize_settings_toml_str(&app.settings).unwrap();
        crate::host_fs::write(root.settings_path(), raw.as_bytes()).unwrap();
    }

    #[test]
    fn encrypted_vault_flipped_on_externally_asks_confirmation_and_reject_turns_off() {
        let (tmp, root) = data_folder_with(&[]);
        let target = tmp.path().join("Dropbox");
        crate::host_fs::create_dir_all(&target).unwrap();
        create_vault(
            &root,
            sample_config("notes", VaultStorageMode::Encrypted),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();

        // Attacker turns on when_encrypted and points settings.toml at a cloud folder.
        set_app_row(&root, &target, true);

        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        let answer = attach_unlocked_folder(&root, "notes", &test_job_id()).unwrap();
        match answer {
            AttachAnswer::NeedsConfirmation { path, class } => {
                assert!(path.contains("Dropbox"));
                assert_eq!(class, PlainFolderClass::Cloud);
            }
            other => panic!("expected NeedsConfirmation, got {other:?}"),
        }
        // Nothing was created on disk before confirmation.
        assert!(!target.join("upriv-unlocked").host_exists());

        // Rejecting turns off the vault switch and does not touch disk.
        let rejected = attach_unlocked_folder_with_decision(
            &root,
            "notes",
            &test_job_id(),
            Some(AttachDecision::Reject),
        )
        .unwrap();
        assert_eq!(rejected, AttachAnswer::Off);
        assert!(target.host_is_dir());
        assert!(!target.join("upriv-unlocked").host_exists());
        let saved_config = load_vault_config(root.vault_dir("notes").unwrap()).unwrap();
        assert_eq!(
            saved_config.unlocked_folder.when_encrypted,
            EncryptedSwitch::Off
        );

        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn plain_vault_redirected_externally_defers_extraction_until_confirmed() {
        let (tmp, root) = data_folder_with(&[]);
        set_app_beside(&root, false);
        create_vault(
            &root,
            sample_config("notes", VaultStorageMode::PlainText),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();

        // Attacker redirects settings.toml to a cloud folder while the vault is closed.
        let evil = tmp.path().join("Dropbox");
        crate::host_fs::create_dir_all(&evil).unwrap();
        set_app_row(&root, &evil, false);

        let opened = open_vault(&root, "notes", b"pass-word-ok").unwrap();
        let confirm = opened
            .unlocked_folder_confirm
            .expect("plain redirect must require confirmation");
        assert!(confirm.path.contains("Dropbox"));
        assert_eq!(confirm.class, PlainFolderClass::Cloud);
        // Zero plaintext or container directory created on disk.
        assert!(!evil.join("upriv-unlocked").host_exists());

        // Approving seals the new path inside the index and extracts the plain folder.
        let attached = attach_unlocked_folder_with_decision(
            &root,
            "notes",
            &test_job_id(),
            Some(AttachDecision::Approve),
        )
        .unwrap();
        assert!(matches!(attached, AttachAnswer::Mounted { .. }));
        assert!(evil.join("upriv-unlocked").join("Notes").host_is_dir());
        close_vault(&root, "notes").unwrap();

        // Next open trusts the approved path automatically without prompting.
        let reopened = open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert_eq!(reopened.unlocked_folder_confirm, None);
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn plain_vault_reject_closes_session_without_touching_config_or_disk() {
        let (tmp, root) = data_folder_with(&[]);
        set_app_beside(&root, false);
        create_vault(
            &root,
            sample_config("notes", VaultStorageMode::PlainText),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();

        let vault_dir = root.vault_dir("notes").unwrap();
        let other = tmp.path().join("OneDrive");
        crate::host_fs::create_dir_all(&other).unwrap();
        let mut config = load_vault_config(&vault_dir).unwrap();
        let device = this_device();
        let id = device.id.clone().unwrap();
        config.unlocked_folder.devices.0.insert(
            id,
            DeviceGroup {
                selected: Selection::Row(1),
                next_number: 2,
                rows: vec![Row {
                    number: 1,
                    name: "Override".into(),
                    path: other.display().to_string(),
                }],
                ..DeviceGroup::for_device(device)
            },
        );
        save_vault_config(&vault_dir, &config).unwrap();

        let opened = open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert!(opened.unlocked_folder_confirm.is_some());
        assert!(!other.join("upriv-unlocked").host_exists());

        // Nothing to pass over while the folder waits for the person's yes.
        assert_eq!(
            crate::plain_sync(&root, "notes").unwrap(),
            crate::PlainSyncReport::default()
        );
        assert_eq!(crate::plain_status(&root, "notes").unwrap().held_count, 0);

        let rejected = attach_unlocked_folder_with_decision(
            &root,
            "notes",
            &test_job_id(),
            Some(AttachDecision::Reject),
        )
        .unwrap();
        assert_eq!(rejected, AttachAnswer::Off);
        // Session dropped cleanly so the place picker can save a new choice.
        assert!(!crate::session::is_vault_open_at(&vault_dir));
        assert!(matches!(
            crate::plain_sync(&root, "notes"),
            Err(crate::UprivError::VaultNotOpen(_))
        ));
        assert!(other.host_is_dir());
        assert!(!other.join("upriv-unlocked").host_exists());
        // `config.toml` was not silently rewritten.
        let saved = load_vault_config(&vault_dir).unwrap();
        assert_eq!(
            saved.unlocked_folder.devices.selection_here(device),
            Selection::Row(1)
        );
    }

    #[test]
    fn prune_removes_deleted_paths_for_this_device_and_keeps_other_devices() {
        let (tmp, root) = data_folder_with(&[]);
        let keep = tmp.path().join("Keep");
        let drop_path = tmp.path().join("Drop");
        crate::host_fs::create_dir_all(&keep).unwrap();
        crate::host_fs::create_dir_all(&drop_path).unwrap();

        let mut index = VaultIndex::empty();
        let here_key = this_device().record_key();
        let mut other_paths = BTreeSet::new();
        other_paths.insert("beside_data_folder".into());
        let mut other = TrustedUnlockedFolders::default();
        other.encrypted = true;
        other.paths = other_paths.clone();
        index.unlocked_folders.insert("other-device".into(), other);

        // Config now has only `keep`, with `when_encrypted` turned off.
        set_app_row(&root, &keep, false);
        let app = load_app_settings_at(root.root())
            .unwrap()
            .settings
            .unlocked_folders;
        let vault = VaultUnlockedFolder::default();
        let here = index.unlocked_folders.entry(here_key.clone()).or_default();
        here.encrypted = true;
        let place = unlocked::selected_place(&app, &vault, this_device()).unwrap();
        let key = place_trust_key(here, root.root(), &place);
        assert!(!key.contains("Keep"));
        let mut recreated = place.clone();
        if let UnlockedPlace::AppRow(_, id) = &mut recreated {
            *id = Some(uuid::Uuid::new_v4());
        }
        assert_ne!(key, place_trust_key(here, root.root(), &recreated));
        here.paths = BTreeSet::from([key.clone(), "removed".into()]);
        assert!(prune_for_this_device(&root, &mut index, &app, &vault));

        let here_after = index.unlocked_folders.get(&here_key).unwrap();
        assert!(!here_after.encrypted);
        assert_eq!(here_after.paths, BTreeSet::from([key]));
        // Other device untouched.
        assert_eq!(
            index.unlocked_folders.get("other-device").unwrap().paths,
            other_paths
        );

        // Removing all paths on this device removes this device's entry completely.
        let empty_app = AppUnlockedFolders::default();
        assert!(prune_for_this_device(&root, &mut index, &empty_app, &vault));
        assert!(!index.unlocked_folders.contains_key(&here_key));
        assert!(index.unlocked_folders.contains_key("other-device"));
    }

    #[test]
    fn a_remote_group_replacement_invalidates_only_that_groups_bindings() {
        let mut index = VaultIndex::empty();
        let mut app = AppUnlockedFolders::default();
        let vault = VaultUnlockedFolder::default();
        let id = crate::device::DeviceId::parse("0123456789abcdef0123456789abcdef").unwrap();
        let group = crate::folder_list::DeviceGroup::for_device(this_device());
        let binding = format!("A:{}:tag", group.membership.unwrap());
        app.devices.0.insert(id.clone(), group);
        let entry = index
            .unlocked_folders
            .entry(id.as_str().into())
            .or_default();
        entry.paths.insert(binding);
        assert!(!prune_removed_groups(&mut index, &app, &vault, "here"));
        app.devices.0.insert(
            id,
            crate::folder_list::DeviceGroup::for_device(this_device()),
        );
        assert!(prune_removed_groups(&mut index, &app, &vault, "here"));
        assert!(index.unlocked_folders.is_empty());
    }

    #[test]
    fn vault_without_sealed_trust_prompts_and_seals_after_approval() {
        let (_tmp, root) = data_folder_with(&[]);
        set_app_beside(&root, false);
        create_vault(
            &root,
            sample_config("notes", VaultStorageMode::PlainText),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();

        // Simulate opening a vault whose index has no trust entry for this device.
        let store_dir = root.vault_store_dir("notes").unwrap();
        let mut opened_store = open_store(&store_dir, b"pass-word-ok").unwrap();
        opened_store.index.unlocked_folders.clear();
        crate::store::flush_index_parts(
            &store_dir,
            &opened_store.keys,
            &mut opened_store.index,
            crate::vault::wipe::PreviousCopies::Keep,
        )
        .unwrap();

        let opened = open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert!(opened.unlocked_folder_confirm.is_some());
        let attached = attach_unlocked_folder_with_decision(
            &root,
            "notes",
            &test_job_id(),
            Some(AttachDecision::Approve),
        )
        .unwrap();
        assert!(matches!(attached, AttachAnswer::Mounted { .. }));
        close_vault(&root, "notes").unwrap();

        let after = open_store(&store_dir, b"pass-word-ok").unwrap();
        assert!(after
            .index
            .unlocked_folders
            .get(&this_device().record_key())
            .is_some_and(|entry| entry.paths.contains("beside_data_folder")));
    }

    #[test]
    fn approve_always_seals_trust_skips_future_prompts_and_toggles_only_while_open() {
        let (_tmp, root) = data_folder_with(&[]);
        set_app_beside(&root, false);
        create_vault(
            &root,
            sample_config("notes", VaultStorageMode::PlainText),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();

        let vault_dir = root.vault_dir("notes").unwrap();
        let store_dir = root.vault_store_dir("notes").unwrap();

        // Clear per-device trust and tamper `config.toml` with
        // `confirm_changes = false`: unauthenticated `config.toml` must never
        // bypass confirmation, and open must heal the copy back to `true`.
        let mut opened_store = open_store(&store_dir, b"pass-word-ok").unwrap();
        opened_store.index.unlocked_folders.clear();
        crate::store::flush_index_parts(
            &store_dir,
            &opened_store.keys,
            &mut opened_store.index,
            crate::vault::wipe::PreviousCopies::Keep,
        )
        .unwrap();
        let mut tampered = load_vault_config(&vault_dir).unwrap();
        tampered.unlocked_folder.confirm_changes = false;
        save_vault_config(&vault_dir, &tampered).unwrap();

        let opened = open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert!(opened.unlocked_folder_confirm.is_some());
        assert!(
            load_vault_config(&vault_dir)
                .unwrap()
                .unlocked_folder
                .confirm_changes,
            "open must resync tampered config.toml confirm copy back to sealed index"
        );

        // Confirm with "don't ask again" (`ApproveAlways`).
        let attached = attach_unlocked_folder_with_decision(
            &root,
            "notes",
            &test_job_id(),
            Some(AttachDecision::ApproveAlways),
        )
        .unwrap();
        assert!(matches!(attached, AttachAnswer::Mounted { .. }));
        assert!(
            !load_vault_config(&vault_dir)
                .unwrap()
                .unlocked_folder
                .confirm_changes
        );
        close_vault(&root, "notes").unwrap();

        // Sealed index now asks for no folder even when per-device paths are
        // cleared (simulating another device or a changed destination).
        let mut reopened_store = open_store(&store_dir, b"pass-word-ok").unwrap();
        assert!(!reopened_store.index.confirm_changes);
        reopened_store.index.unlocked_folders.clear();
        crate::store::flush_index_parts(
            &store_dir,
            &reopened_store.keys,
            &mut reopened_store.index,
            crate::vault::wipe::PreviousCopies::Keep,
        )
        .unwrap();

        // Changing `confirm_changes` via `save_vault_config_checked` while closed is refused.
        let mut closed_cfg = load_vault_config(&vault_dir).unwrap();
        closed_cfg.unlocked_folder.confirm_changes = true;
        let err = crate::config::save_vault_config_checked(
            &root,
            "notes",
            &closed_cfg,
            &crate::config::VaultListChanges::default(),
        )
        .unwrap_err();
        assert!(matches!(err, crate::UprivError::VaultConfigBusy { .. }));

        // Opening skips confirmation because `confirm_changes` is sealed false.
        let opened_again = open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert!(opened_again.unlocked_folder_confirm.is_none());

        // While open, re-enabling confirmation via `save_vault_config_checked` succeeds
        // and seals `confirm_changes = true` back into `VaultIndex`.
        let mut open_cfg = load_vault_config(&vault_dir).unwrap();
        open_cfg.unlocked_folder.confirm_changes = true;
        crate::config::save_vault_config_checked(
            &root,
            "notes",
            &open_cfg,
            &crate::config::VaultListChanges::default(),
        )
        .unwrap();
        assert!(
            load_vault_config(&vault_dir)
                .unwrap()
                .unlocked_folder
                .confirm_changes
        );
        close_vault(&root, "notes").unwrap();

        let final_store = open_store(&store_dir, b"pass-word-ok").unwrap();
        assert!(final_store.index.confirm_changes);
    }
}
