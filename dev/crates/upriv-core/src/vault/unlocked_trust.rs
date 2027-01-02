//! Sealed per-device trust for unlocked-folder destinations (`VaultIndex::unlocked_folders`).
//!
//! `vault_settings.toml` and `app_settings.toml` are unauthenticated, so an edit outside
//! Upriv could enable an encrypted vault's unlocked folder or point an
//! unlocked folder at a cloud-synced directory. This module compares the
//! resolved destination against what is sealed inside the encrypted index. An
//! approval is for a path: a row's folder found on another drive letter or
//! mount point asks once there.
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

use crate::device::{this_device, ThisDevice};
use crate::folder_list::unlocked::{
    self, encrypted_folder_on, AppUnlockedFolders, UnlockedPlace, VaultUnlockedFolder,
};
use crate::folder_list::ListKind;
use crate::paths::DataFolder;
use crate::settings::{load_app_settings_at, VaultSettings};
use crate::store::{TrustedUnlockedFolders, VaultIndex};

use super::plain::PlainFolderClass;

/// The approval of the folder beside the data folder.
const BESIDE_KEY: &str = "beside_data_folder";

/// Destination waiting for the user's explicit confirmation after unlock
/// before Upriv mounts it or writes plain-text files into it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnlockedFolderConfirm {
    pub path: String,
    pub class: PlainFolderClass,
}

/// The sealed name of `place`. Moving the data folder preserves Beside. A
/// row is bound to its list, to the lifetime of its device group, and to the
/// path of its Upriv folder. A row found on another drive letter or mount point
/// is bound to its folder ID too: its approval goes with the row.
fn place_trust_key(
    entry: &TrustedUnlockedFolders,
    data_folder: &Path,
    place: &UnlockedPlace,
) -> String {
    let Some(group) = group_binding(place) else {
        return BESIDE_KEY.into();
    };
    let path = place.upriv_folder(data_folder);
    let at = keyed_tag(entry, "path", &group, path.as_os_str().as_encoded_bytes());
    match place.found().and(folder_binding(entry, place)) {
        Some(folder) => format!("{folder}{at}"),
        None => format!("{group}{at}"),
    }
}

/// How each approval of `place` found away from its saved path begins.
fn folder_binding(entry: &TrustedUnlockedFolders, place: &UnlockedPlace) -> Option<String> {
    let group = group_binding(place)?;
    let id = place.row()?.id.as_deref()?;
    let folder = keyed_tag(entry, "folder", &group, id.as_bytes());
    Some(format!("{group}{folder}:"))
}

/// How each approval of a row begins: its list and its device group.
fn group_binding(place: &UnlockedPlace) -> Option<String> {
    let (scope, row) = match place {
        UnlockedPlace::Beside => return None,
        UnlockedPlace::AppRow(row) => ('A', row),
        UnlockedPlace::VaultRow(row) => ('V', row),
    };
    Some(format!("{scope}:{}:", row.membership.unwrap_or_default()))
}

fn keyed_tag(entry: &TrustedUnlockedFolders, what: &str, group: &str, value: &[u8]) -> String {
    use hmac::{Hmac, KeyInit, Mac};
    let mut mac =
        Hmac::<sha2::Sha256>::new_from_slice(&entry.key).expect("HMAC accepts any key length");
    mac.update(format!("upriv/unlocked-folder/{what}/v1:{group}").as_bytes());
    mac.update(value);
    mac.finalize()
        .into_bytes()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// The approvals this device's lists still stand for: the places `app` and
/// `vault` name, and what the approvals of their folders found on another
/// drive letter begin with.
struct Configured {
    keys: BTreeSet<String>,
    found: Vec<String>,
}

impl Configured {
    fn of(
        entry: &TrustedUnlockedFolders,
        data_folder: &Path,
        app: &AppUnlockedFolders,
        vault: &VaultUnlockedFolder,
        device: &ThisDevice,
    ) -> Self {
        let mut chain = unlocked::chain(app, vault, device);
        chain.retain(|place| {
            place
                .row()
                .is_none_or(|row| row.usable(device, ListKind::UnlockedFolder))
        });
        Self {
            keys: chain
                .iter()
                .map(|place| place_trust_key(entry, data_folder, place))
                .collect(),
            found: chain
                .iter()
                .filter_map(|place| folder_binding(entry, place))
                .collect(),
        }
    }

    fn stands_for(&self, key: &str) -> bool {
        self.keys.contains(key) || self.found.iter().any(|folder| key.starts_with(folder))
    }
}

/// Initial sealed trust map for a brand-new vault created on this device.
pub(crate) fn initial_trust_on_create(
    root: &DataFolder,
    settings: &VaultSettings,
) -> BTreeMap<String, TrustedUnlockedFolders> {
    let app = load_app_settings_at(root.root())
        .map(|loaded| loaded.settings.unlocked_folders)
        .unwrap_or_default();
    let device = this_device();
    let encrypted = encrypted_folder_on(&app, &settings.unlocked_folder);
    let mut entry = TrustedUnlockedFolders::default();
    entry.encrypted = encrypted;
    entry.paths = Configured::of(&entry, root.root(), &app, &settings.unlocked_folder, device).keys;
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
    settings: &VaultSettings,
) {
    let app = load_app_settings_at(root.root())
        .map(|loaded| loaded.settings.unlocked_folders)
        .unwrap_or_default();
    let device = this_device();
    let entry = index
        .unlocked_folders
        .entry(device.record_key())
        .or_default();
    let configured = Configured::of(entry, root.root(), &app, &settings.unlocked_folder, device);
    entry.paths.extend(configured.keys);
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
            if binding == BESIDE_KEY {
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
    let configured = Configured::of(entry, root.root(), app, vault, device);
    let before = entry.clone();
    entry.paths.retain(|key| configured.stands_for(key));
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

/// Keep `vault_settings.toml`'s `[unlocked_folder] confirm_changes` copy aligned with
/// the sealed `VaultIndex::confirm_changes`. The sealed index always wins; an
/// external edit to `vault_settings.toml` cannot turn confirmation off.
pub(crate) fn sync_confirm_copy(
    vault_dir: &Path,
    settings: &mut VaultSettings,
    index: &VaultIndex,
) {
    if settings.unlocked_folder.confirm_changes != index.confirm_changes {
        settings.unlocked_folder.confirm_changes = index.confirm_changes;
        let _ = crate::settings::save_vault_settings(vault_dir, settings);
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
    use crate::folder_list::moved::tests::pretend_drive;
    use crate::folder_list::unlocked::{AppUnlockedChoice, EncryptedSwitch};
    use crate::folder_list::{Choice, DeviceGroup};
    use crate::host_fs::HostFsQuery;
    use crate::settings::{
        load_app_settings_at, load_vault_settings, save_vault_settings, serialize_app_settings_toml,
    };
    use crate::store::{open_store, VaultPlainFiles, VaultStorage, VaultStorageMode};
    use crate::test_support::FAST_KDF;
    use crate::test_support::{data_folder_with, test_job_id};
    use crate::vault::{
        attach_unlocked_folder, attach_unlocked_folder_with_decision, close_vault, create_vault,
        open_vault, AttachAnswer, AttachDecision,
    };

    fn sample_settings(id: &str, mode: VaultStorageMode) -> VaultSettings {
        let mut settings: VaultSettings = toml::from_str(&format!(
            r#"
[vault]
id = "{id}"
display_name = "Notes"
order = 1
[storage]
mode = "encrypted"
"#
        ))
        .expect("settings");
        settings.storage = VaultStorage {
            mode,
            plain_files: VaultPlainFiles::Whole,
        };
        settings
    }

    fn set_app_beside(root: &DataFolder, when_encrypted: bool) {
        let mut app = load_app_settings_at(root.root()).unwrap();
        app.settings.unlocked_folders.when_encrypted = when_encrypted;
        app.settings.unlocked_folders.devices.use_always_here(
            this_device(),
            Choice::Fixed(AppUnlockedChoice::BesideDataFolder),
        );
        let raw = serialize_app_settings_toml(&app.settings).unwrap();
        crate::host_fs::write(root.app_settings_path(), raw.as_bytes()).unwrap();
    }

    fn set_app_row(root: &DataFolder, path: &Path, when_encrypted: bool) {
        let mut app = load_app_settings_at(root.root()).unwrap();
        app.settings.unlocked_folders.when_encrypted = when_encrypted;
        let group = DeviceGroup::with_rows(&[path]);
        app.settings.unlocked_folders.devices.set_here(group);
        let raw = serialize_app_settings_toml(&app.settings).unwrap();
        crate::host_fs::write(root.app_settings_path(), raw.as_bytes()).unwrap();
    }

    #[test]
    fn encrypted_vault_flipped_on_externally_asks_confirmation_and_reject_turns_off() {
        let (tmp, root) = data_folder_with(&[]);
        let target = tmp.path().join("Dropbox");
        crate::host_fs::create_dir_all(&target).unwrap();
        create_vault(
            &root,
            sample_settings("notes", VaultStorageMode::Encrypted),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();

        // Attacker turns on when_encrypted and points app_settings.toml at a cloud folder.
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
        let saved_settings = load_vault_settings(root.vault_dir("notes").unwrap()).unwrap();
        assert_eq!(
            saved_settings.unlocked_folder.when_encrypted,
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
            sample_settings("notes", VaultStorageMode::PlainText),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();

        // Attacker redirects app_settings.toml to a cloud folder while the vault is closed.
        let evil = tmp.path().join("Dropbox");
        crate::host_fs::create_dir_all(&evil).unwrap();
        set_app_row(&root, &evil, false);

        let opened = open_vault(&root, "notes", b"pass-word-ok").unwrap();
        let confirm = opened
            .unlocked_folder_confirm
            .expect("plain redirect must require confirmation");
        assert!(confirm.path.contains("Dropbox"));
        assert_eq!(confirm.class, PlainFolderClass::Cloud);
        // No readable file and no Upriv folder is made on disk.
        assert!(!evil.join("upriv-unlocked").host_exists());

        // An approval of another folder than the one shown asks again.
        let elsewhere = AttachDecision::Approve {
            path: tmp.path().join("elsewhere").display().to_string(),
        };
        let asked =
            attach_unlocked_folder_with_decision(&root, "notes", &test_job_id(), Some(elsewhere));
        assert!(matches!(
            asked.unwrap(),
            AttachAnswer::NeedsConfirmation { path, .. } if path == confirm.path
        ));
        assert!(!evil.join("upriv-unlocked").host_exists());

        // Approving seals the new path inside the index and extracts the plain folder.
        let attached = attach_unlocked_folder_with_decision(
            &root,
            "notes",
            &test_job_id(),
            Some(AttachDecision::Approve { path: confirm.path }),
        )
        .unwrap();
        assert!(matches!(attached, AttachAnswer::Mounted { .. }));
        assert!(evil.join("upriv-unlocked/notes").host_is_dir());
        close_vault(&root, "notes").unwrap();

        // Next open trusts the approved path automatically without prompting.
        let reopened = open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert_eq!(reopened.unlocked_folder_confirm, None);
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn plain_vault_reject_closes_session_without_touching_settings_or_disk() {
        let (tmp, root) = data_folder_with(&[]);
        set_app_beside(&root, false);
        create_vault(
            &root,
            sample_settings("notes", VaultStorageMode::PlainText),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();

        let vault_dir = root.vault_dir("notes").unwrap();
        let other = tmp.path().join("OneDrive");
        crate::host_fs::create_dir_all(&other).unwrap();
        let mut settings = load_vault_settings(&vault_dir).unwrap();
        crate::test_support::unlocked_rows(&mut settings, &[&other]);
        let listed = settings.unlocked_folder.devices.clone();
        save_vault_settings(&vault_dir, &settings).unwrap();

        let opened = open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert!(opened.unlocked_folder_confirm.is_some());
        assert!(!other.join("upriv-unlocked").host_exists());

        // Nothing to pass over while the folder waits for the person's yes.
        assert_eq!(
            crate::plain_sync(&root, "notes").unwrap(),
            crate::PlainSyncReport::default()
        );
        let status = crate::plain_status(&root, "notes").unwrap();
        assert_eq!(
            (status.held_removed.count, status.held_shrunk.count),
            (0, 0)
        );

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
        // `vault_settings.toml` was not silently rewritten.
        let saved = load_vault_settings(&vault_dir).unwrap();
        assert_eq!(saved.unlocked_folder.devices, listed);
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

        // The settings now have only `keep`, with `when_encrypted` turned off.
        set_app_row(&root, &keep, false);
        let app = load_app_settings_at(root.root())
            .unwrap()
            .settings
            .unlocked_folders;
        let vault = VaultUnlockedFolder::default();
        let here = index.unlocked_folders.entry(here_key.clone()).or_default();
        here.encrypted = true;
        let place = unlocked::chain(&app, &vault, this_device()).remove(0);
        let key = place_trust_key(here, root.root(), &place);
        assert!(!key.contains("Keep"));
        let mut recreated = place.clone();
        if let UnlockedPlace::AppRow(row) = &mut recreated {
            row.membership = Some(uuid::Uuid::new_v4());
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

    /// The drive took another letter or mount point: its folder is found
    /// there, asked about once, and both paths stay approved.
    #[test]
    fn a_folder_found_on_another_drive_letter_is_asked_about_once() {
        let (tmp, root) = data_folder_with(&[]);
        let (old, new) = (tmp.path().join("old"), tmp.path().join("new"));
        crate::host_fs::create_dir_all(old.join("Open")).unwrap();
        set_app_row(&root, &old.join("Open"), false);
        create_vault(
            &root,
            sample_settings("notes", VaultStorageMode::PlainText),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let open = || {
            let opened = open_vault(&root, "notes", b"pass-word-ok").unwrap();
            opened.unlocked_folder_confirm.map(|confirm| confirm.path)
        };
        assert_eq!(open(), None);
        close_vault(&root, "notes").unwrap();

        std::fs::rename(&old, &new).unwrap();
        pretend_drive(&new);
        let path = open().expect("another path asks");
        let folder = new.join("Open").join("upriv-unlocked").join("notes");
        assert_eq!(path, folder.display().to_string());
        let decision = Some(AttachDecision::Approve { path });
        attach_unlocked_folder_with_decision(&root, "notes", &test_job_id(), decision).unwrap();
        assert!(folder.host_is_dir());
        close_vault(&root, "notes").unwrap();
        assert_eq!(open(), None);
        close_vault(&root, "notes").unwrap();

        std::fs::rename(&new, &old).unwrap();
        assert_eq!(open(), None);
        assert!(old.join("Open/upriv-unlocked/notes").host_is_dir());
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn vault_without_sealed_trust_prompts_and_seals_after_approval() {
        let (_tmp, root) = data_folder_with(&[]);
        set_app_beside(&root, false);
        create_vault(
            &root,
            sample_settings("notes", VaultStorageMode::PlainText),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();

        // Simulate opening a vault whose index has no trust entry for this device.
        let store_dir = root.vault_store_dir("notes").unwrap();
        let mut opened_store = open_store(&store_dir, b"pass-word-ok").unwrap();
        opened_store.index.unlocked_folders.clear();
        crate::store::flush_index_parts(
            &crate::store::StoreAnchor::open(&store_dir),
            &opened_store.keys,
            &mut opened_store.index,
            crate::vault::wipe::PreviousCopies::Keep,
        )
        .unwrap();

        let opened = open_vault(&root, "notes", b"pass-word-ok").unwrap();
        let path = opened.unlocked_folder_confirm.unwrap().path;
        let attached = attach_unlocked_folder_with_decision(
            &root,
            "notes",
            &test_job_id(),
            Some(AttachDecision::Approve { path }),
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
            sample_settings("notes", VaultStorageMode::PlainText),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();

        let vault_dir = root.vault_dir("notes").unwrap();
        let store_dir = root.vault_store_dir("notes").unwrap();

        // Clear per-device trust and tamper `vault_settings.toml` with
        // `confirm_changes = false`: unauthenticated `vault_settings.toml` must never
        // bypass confirmation, and open must heal the copy back to `true`.
        let mut opened_store = open_store(&store_dir, b"pass-word-ok").unwrap();
        opened_store.index.unlocked_folders.clear();
        crate::store::flush_index_parts(
            &crate::store::StoreAnchor::open(&store_dir),
            &opened_store.keys,
            &mut opened_store.index,
            crate::vault::wipe::PreviousCopies::Keep,
        )
        .unwrap();
        let mut tampered = load_vault_settings(&vault_dir).unwrap();
        tampered.unlocked_folder.confirm_changes = false;
        save_vault_settings(&vault_dir, &tampered).unwrap();

        let opened = open_vault(&root, "notes", b"pass-word-ok").unwrap();
        let path = opened.unlocked_folder_confirm.unwrap().path;
        assert!(
            load_vault_settings(&vault_dir)
                .unwrap()
                .unlocked_folder
                .confirm_changes,
            "open must resync tampered vault_settings.toml confirm copy back to sealed index"
        );

        // Confirm with "don't ask again" (`ApproveAlways`).
        let attached = attach_unlocked_folder_with_decision(
            &root,
            "notes",
            &test_job_id(),
            Some(AttachDecision::ApproveAlways { path }),
        )
        .unwrap();
        assert!(matches!(attached, AttachAnswer::Mounted { .. }));
        assert!(
            !load_vault_settings(&vault_dir)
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
            &crate::store::StoreAnchor::open(&store_dir),
            &reopened_store.keys,
            &mut reopened_store.index,
            crate::vault::wipe::PreviousCopies::Keep,
        )
        .unwrap();

        // Changing `confirm_changes` via `save_vault_settings_checked` while closed is refused.
        let mut closed_cfg = load_vault_settings(&vault_dir).unwrap();
        closed_cfg.unlocked_folder.confirm_changes = true;
        let err = crate::settings::save_vault_settings_checked(
            &root,
            "notes",
            &closed_cfg,
            &crate::settings::VaultListChanges::default(),
        )
        .unwrap_err();
        assert!(matches!(err, crate::UprivError::VaultSettingsBusy { .. }));

        // Opening skips confirmation because `confirm_changes` is sealed false.
        let opened_again = open_vault(&root, "notes", b"pass-word-ok").unwrap();
        assert!(opened_again.unlocked_folder_confirm.is_none());

        // While open, re-enabling confirmation via `save_vault_settings_checked` succeeds
        // and seals `confirm_changes = true` back into `VaultIndex`.
        let mut open_cfg = load_vault_settings(&vault_dir).unwrap();
        open_cfg.unlocked_folder.confirm_changes = true;
        crate::settings::save_vault_settings_checked(
            &root,
            "notes",
            &open_cfg,
            &crate::settings::VaultListChanges::default(),
        )
        .unwrap();
        assert!(
            load_vault_settings(&vault_dir)
                .unwrap()
                .unlocked_folder
                .confirm_changes
        );
        close_vault(&root, "notes").unwrap();

        let final_store = open_store(&store_dir, b"pass-word-ok").unwrap();
        assert!(final_store.index.confirm_changes);
    }
}
