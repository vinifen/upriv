//! Edit gates for `vault_settings_save` (parity with `@upriv/shared` edit-policy).
//!
//! Contract: `apps/shared/src/domain/edit-policy/edit-policy.json`
//! (`rustSettingsSaveQuietTargets`).
//!
//! Process-side backstop for **open session**, **mid-close**, and **Argon2 in flight**
//! (`UNLOCK_GATE` — same idea as `vault_activity_blocks_root_switch`).
//! Pipeline statuses like `opening` / `creating` are UI-only — core does not see them.
//! Prefer `SETTINGS_SAVE_QUIET_TARGETS` + `quiet_targets_changed` staying in lockstep
//! (parity test below).

use std::path::Path;

use crate::device::{this_device, ThisDevice};
use crate::error::{Result, UprivError};
use crate::paths::DataFolder;
use crate::session::{
    is_unlock_in_flight, is_vault_closing_at, is_vault_open_at, is_vault_preparing_at,
    try_with_vault_dir_lock,
};
use crate::settings::list_saves::{apply_vault_lists, ListsSaved, VaultListChanges};
use crate::settings::VaultSettings;

/// Targets refused while the vault session is open, mid-close, or Argon2 is in flight.
/// Keep in sync with `edit-policy.json` → `rustSettingsSaveQuietTargets`.
/// `vault.display_name` / `vault.id` are not listed: they are `VaultSettingsInvalid`
/// (must use `vault_rename`), never `vault_settings_busy`. `[storage]` is not a
/// target at all: a save stores the one on disk ([`save_vault_settings_checked`]).
pub const SETTINGS_SAVE_QUIET_TARGETS: &[&str] = &["unlocked_folder"];

/// Which quiet targets a save changes: this device's unlocked folder group
/// or the vault's encrypted switch. Other devices' groups change any time.
pub fn quiet_targets_changed(
    before: &VaultSettings,
    after: &VaultSettings,
    lists: &VaultListChanges,
    device: &ThisDevice,
) -> Vec<&'static str> {
    let mut out = Vec::new();
    if before.unlocked_folder.when_encrypted != after.unlocked_folder.when_encrypted
        || lists.unlocked_folder.touches_here(device)
    {
        out.push("unlocked_folder");
    }
    out
}

fn session_blocks_quiet(vault_dir: &Path) -> bool {
    is_vault_open_at(vault_dir) || is_vault_closing_at(vault_dir) || is_unlock_in_flight()
}

/// Refuse a settings save when quiet-gated fields change while busy.
pub fn refuse_settings_save_if_busy(
    vault_dir: &Path,
    before: &VaultSettings,
    after: &VaultSettings,
    lists: &VaultListChanges,
) -> Result<()> {
    if !session_blocks_quiet(vault_dir) {
        return Ok(());
    }
    let changed = quiet_targets_changed(before, after, lists, this_device());
    if let Some(target) = changed.first() {
        return Err(UprivError::VaultSettingsBusy {
            target: (*target).into(),
        });
    }
    Ok(())
}

/// Load current settings, enforce edit policy, then write `after` with
/// `lists` applied to the lists as the file holds them now.
///
/// A preparing vault (open, export, or a password or Unlock effort change)
/// returns [`UprivError::VaultBusy`] without waiting on the directory lock. The
/// settings save budget is 30 seconds; a change can hold that lock for minutes.
/// `password_changed_at`, `[storage]`, `[deleting]`, and `[importing]` stay
/// the values already on disk. Only a password change writes the first; only
/// the Storage change, a reset at open, an import, and the rebuild write the
/// second; only a delete the third; only an import and the unlock that keeps
/// what it got in the last. So a settings form never changes or clears them.
///
/// A plaintext folder left by an earlier session blocks a change of this
/// device's unlocked folder.
///
/// A folder the person named takes its name first, once the save is known to
/// be a valid one, and with no lock of the vault held.
pub fn save_vault_settings_checked(
    root: &DataFolder,
    vault_id: &str,
    after: &VaultSettings,
    lists: &VaultListChanges,
) -> Result<ListsSaved> {
    let vault_dir = root.vault_dir(vault_id)?;
    let vault_dir = vault_dir.as_path();
    if is_vault_preparing_at(vault_dir) {
        return Err(UprivError::VaultBusy);
    }
    let mut lists = lists.clone();
    let mut unchanged_names = Vec::new();
    if lists.names_here() {
        try_with_vault_dir_lock(vault_dir, || {
            settings_to_store(root, vault_id, vault_dir, after, &lists).map(drop)
        })?;
        unchanged_names = crate::vault::name_vault_folders(root, vault_id, &mut lists);
    }
    try_with_vault_dir_lock(vault_dir, || {
        let (stored, confirm_changed) =
            settings_to_store(root, vault_id, vault_dir, after, &lists)?;
        if confirm_changed {
            crate::session::with_open_session(vault_dir, |session| {
                let prev = session.index.confirm_changes;
                session.index.confirm_changes = stored.unlocked_folder.confirm_changes;
                if let Err(err) = crate::vault::fs::commit(session) {
                    session.index.confirm_changes = prev;
                    return Err(err);
                }
                Ok(())
            })?;
        }
        crate::settings::save_vault_settings(vault_dir, &stored)?;
        crate::clipboard::reconfigure_for_vault(vault_dir, &stored.clipboard);
        Ok(())
    })?;
    let device_registry_pending = (!lists.backup.is_empty() || !lists.unlocked_folder.is_empty())
        && !super::app_settings::reconcile_devices(root);
    Ok(ListsSaved {
        device_registry_pending,
        unchanged_names,
        ..ListsSaved::default()
    })
}

/// What a save of `after` with `lists` stores for the vault, and whether
/// Confirm new or changed folders changes with it; or why it cannot be saved.
/// The caller holds the vault's directory lock.
fn settings_to_store(
    root: &DataFolder,
    vault_id: &str,
    vault_dir: &Path,
    after: &VaultSettings,
    lists: &VaultListChanges,
) -> Result<(VaultSettings, bool)> {
    if is_vault_preparing_at(vault_dir) {
        return Err(UprivError::VaultBusy);
    }
    let before = crate::settings::load_vault_settings(vault_dir)?;
    crate::vault::refuse_newer_vault_files(root, vault_dir)?;
    if before.deleting.is_some() {
        return Err(UprivError::VaultDeleting);
    }
    // Id / display_name are never a live `vault_settings_save` — always
    // `vault_rename` first, even when the session is busy (do not mask as
    // `vault_settings_busy`).
    if after.vault.id != before.vault.id {
        return Err(UprivError::VaultSettingsInvalid {
            path: crate::settings::vault_settings_path(vault_dir),
            detail: "changing [vault].id requires a migration flow; close vault and rename folder"
                .into(),
        });
    }
    if after.vault.display_name != before.vault.display_name {
        return Err(UprivError::VaultSettingsInvalid {
            path: crate::settings::vault_settings_path(vault_dir),
            detail: "changing [vault].display_name requires vault_rename".into(),
        });
    }
    refuse_settings_save_if_busy(vault_dir, &before, after, lists)?;
    if !quiet_targets_changed(&before, after, lists, this_device()).is_empty() {
        crate::vault::ensure_no_leftover(root, vault_id)?;
    }
    let confirm_changed =
        after.unlocked_folder.confirm_changes != before.unlocked_folder.confirm_changes;
    if confirm_changed && (!is_vault_open_at(vault_dir) || is_vault_closing_at(vault_dir)) {
        return Err(UprivError::VaultSettingsBusy {
            target: "unlocked_folder.confirm_changes".into(),
        });
    }
    let mut stored = after.clone();
    stored.security.password_changed_at = before.security.password_changed_at.clone();
    stored.storage = before.storage;
    stored.deleting = before.deleting;
    stored.importing = before.importing.clone();
    apply_vault_lists(root, &before, &mut stored, lists)?;
    Ok((stored, confirm_changed))
}

#[cfg(test)]
mod storage_tests {
    use super::*;
    use crate::store::{VaultPlainFiles, VaultStorage, VaultStorageMode};
    use crate::test_support::{data_folder_with, quiet_settings, FAST_KDF};
    use crate::vault::{close_vault, create_vault, open_vault};

    const PLAIN_WHOLE: VaultStorage = VaultStorage {
        mode: VaultStorageMode::PlainText,
        plain_files: VaultPlainFiles::Whole,
    };

    fn stored_storage(root: &DataFolder) -> VaultStorage {
        let vault_dir = root.vault_dir("notes").unwrap();
        crate::settings::load_vault_settings(&vault_dir)
            .unwrap()
            .storage
    }

    #[test]
    fn a_save_stores_the_storage_value_on_disk_whatever_it_is_sent() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            quiet_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let vault_dir = root.vault_dir("notes").unwrap();
        let mut after = crate::settings::load_vault_settings(&vault_dir).unwrap();
        after.storage = PLAIN_WHOLE;
        after.vault.order = 7;
        save_vault_settings_checked(&root, "notes", &after, &VaultListChanges::default()).unwrap();
        assert_eq!(stored_storage(&root), VaultStorage::default());
        let saved = crate::settings::load_vault_settings(&vault_dir).unwrap();
        assert_eq!(saved.vault.order, 7);

        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        save_vault_settings_checked(&root, "notes", &after, &VaultListChanges::default())
            .expect("a save while open is no storage change");
        assert_eq!(stored_storage(&root), VaultStorage::default());
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_save_keeps_the_import_mark_on_disk_whatever_it_is_sent() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            quiet_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .unwrap();
        let vault_dir = root.vault_dir("notes").unwrap();
        let mut marked = crate::settings::load_vault_settings(&vault_dir).unwrap();
        let mark = crate::settings::vault_settings::VaultImportingSection {
            started_at: "2026-11-24T00:20:46.000Z".into(),
        };
        marked.importing = Some(mark.clone());
        crate::settings::save_vault_settings(&vault_dir, &marked).unwrap();

        // A form that never saw the mark cannot clear it.
        let mut after = marked.clone();
        after.importing = None;
        after.vault.order = 7;
        save_vault_settings_checked(&root, "notes", &after, &VaultListChanges::default()).unwrap();
        let saved = crate::settings::load_vault_settings(&vault_dir).unwrap();
        assert_eq!(saved.importing, Some(mark));
        assert_eq!(saved.vault.order, 7);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::{with_unlock_lock, with_vault_dir_lock, PreparingGuard};
    use crate::test_support::{data_folder_with, FAST_KDF};
    use crate::vault::{close_vault, create_vault, open_vault};
    use std::sync::mpsc;
    use std::time::Duration;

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
    fn quiet_targets_list_matches_shared_contract() {
        let contract: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../apps/shared/src/domain/edit-policy/edit-policy.json"
        ))
        .expect("edit-policy.json");
        let expected = contract["rustSettingsSaveQuietTargets"]
            .as_array()
            .expect("array")
            .iter()
            .map(|v| v.as_str().expect("str"))
            .collect::<Vec<_>>();
        assert_eq!(SETTINGS_SAVE_QUIET_TARGETS, expected.as_slice());
    }

    #[test]
    fn quiet_targets_changed_covers_every_listed_target() {
        let before = sample_settings("notes", "Notes");
        let mut after = before.clone();
        after.unlocked_folder.when_encrypted = crate::folder_list::unlocked::EncryptedSwitch::On;
        after.storage.mode = crate::store::VaultStorageMode::PlainText;
        let mut changed =
            quiet_targets_changed(&before, &after, &VaultListChanges::default(), this_device());
        changed.sort_unstable();
        let mut expected = SETTINGS_SAVE_QUIET_TARGETS.to_vec();
        expected.sort_unstable();
        assert_eq!(changed, expected);
    }

    #[test]
    fn open_session_blocks_display_name_save() {
        let (_tmp, root) = data_folder_with(&[]);
        let settings = sample_settings("notes", "Notes");
        create_vault(&root, settings, b"pass-word-ok", FAST_KDF).expect("create");
        open_vault(&root, "notes", b"pass-word-ok").expect("open");
        let dir = root.vault_dir("notes").unwrap();
        let mut after = crate::settings::load_vault_settings(&dir).unwrap();
        after.vault.display_name = "Renamed".into();
        let err = save_vault_settings_checked(&root, "notes", &after, &VaultListChanges::default())
            .unwrap_err();
        assert!(
            matches!(err, UprivError::VaultSettingsInvalid { .. }),
            "display_name change must not use vault_settings_save: {err:?}"
        );
        close_vault(&root, "notes").expect("close");
        assert!(
            !crate::session::is_vault_open_at(&dir),
            "open session must clear after close"
        );
        assert!(
            !crate::session::is_vault_closing_at(&dir),
            "closing mark must clear after close"
        );
        let err = save_vault_settings_checked(&root, "notes", &after, &VaultListChanges::default())
            .unwrap_err();
        assert!(
            matches!(err, UprivError::VaultSettingsInvalid { .. }),
            "display_name change stays blocked when closed: {err:?}"
        );
    }

    fn this_device_rows(rows: Vec<crate::folder_list::Row>) -> VaultListChanges {
        let mut lists = VaultListChanges::default();
        if let Some(id) = this_device().id.clone() {
            lists.backup.groups.insert(
                id,
                crate::folder_list::GroupChange {
                    rows: Some(rows),
                    ..crate::folder_list::GroupChange::default()
                },
            );
        }
        lists
    }

    #[test]
    fn a_new_backup_row_must_be_a_usable_path() {
        if this_device().id.is_none() {
            return;
        }
        let (_tmp, root) = data_folder_with(&[]);
        let settings = sample_settings("notes", "Notes");
        create_vault(&root, settings, b"pass-word-ok", FAST_KDF).expect("create");
        let dir = root.vault_dir("notes").unwrap();
        let after = crate::settings::load_vault_settings(&dir).unwrap();
        let row = |path: String| crate::folder_list::Row {
            number: 1,
            name: String::new(),
            path,
            id: None,
        };
        assert!(matches!(
            save_vault_settings_checked(
                &root,
                "notes",
                &after,
                &this_device_rows(vec![row("relative/folder".into())])
            ),
            Err(UprivError::FolderPathRefused { .. })
        ));
        let inside = root.root().join(".upriv/mine").display().to_string();
        assert!(matches!(
            save_vault_settings_checked(
                &root,
                "notes",
                &after,
                &this_device_rows(vec![row(inside)])
            ),
            Err(UprivError::FolderPathRefused { .. })
        ));
        let saved = crate::settings::load_vault_settings(&dir).unwrap();
        assert!(saved.backup.devices.is_empty());
    }

    #[test]
    fn a_settings_window_without_list_changes_keeps_the_rows_on_disk() {
        if this_device().id.is_none() {
            return;
        }
        let (tmp, root) = data_folder_with(&[]);
        let settings = sample_settings("notes", "Notes");
        create_vault(&root, settings, b"pass-word-ok", FAST_KDF).expect("create");
        let dir = root.vault_dir("notes").unwrap();
        let stale = crate::settings::load_vault_settings(&dir).unwrap();
        let drive = tmp.path().join("drive").display().to_string();
        let row = crate::folder_list::Row {
            number: 1,
            name: String::new(),
            path: drive,
            id: None,
        };
        save_vault_settings_checked(&root, "notes", &stale, &this_device_rows(vec![row])).unwrap();

        let mut later = stale.clone();
        later.vault.order = 9;
        save_vault_settings_checked(&root, "notes", &later, &VaultListChanges::default())
            .expect("order saves");
        let saved = crate::settings::load_vault_settings(&dir).unwrap();
        assert_eq!(saved.vault.order, 9);
        assert_eq!(saved.backup.devices.rows_here(this_device()).len(), 1);
    }

    #[test]
    fn closed_session_allows_order_save() {
        let (_tmp, root) = data_folder_with(&[]);
        let settings = sample_settings("notes", "Notes");
        create_vault(&root, settings, b"pass-word-ok", FAST_KDF).expect("create");
        let dir = root.vault_dir("notes").unwrap();
        let mut after = crate::settings::load_vault_settings(&dir).unwrap();
        after.vault.order = 5;
        save_vault_settings_checked(&root, "notes", &after, &VaultListChanges::default())
            .expect("order when closed");
        let saved = crate::settings::load_vault_settings(&dir).unwrap();
        assert_eq!(saved.vault.order, 5);
    }

    #[test]
    fn open_session_allows_order_save() {
        let (_tmp, root) = data_folder_with(&[]);
        let settings = sample_settings("notes", "Notes");
        create_vault(&root, settings, b"pass-word-ok", FAST_KDF).expect("create");
        open_vault(&root, "notes", b"pass-word-ok").expect("open");
        let dir = root.vault_dir("notes").unwrap();
        let mut after = crate::settings::load_vault_settings(&dir).unwrap();
        after.vault.order = 6;
        save_vault_settings_checked(&root, "notes", &after, &VaultListChanges::default())
            .expect("order anytime");
        let saved = crate::settings::load_vault_settings(&dir).unwrap();
        assert_eq!(saved.vault.order, 6);
        close_vault(&root, "notes").expect("close");
    }

    #[test]
    fn closing_mark_blocks_quiet_target() {
        let dir = std::path::PathBuf::from(format!(
            "/upriv-test-edit-policy-closing-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _guard = crate::session::ClosingGuard::enter(&dir);
        let before = sample_settings("x", "X");
        let mut after = before.clone();
        after.unlocked_folder.when_encrypted = crate::folder_list::unlocked::EncryptedSwitch::On;
        let err = refuse_settings_save_if_busy(&dir, &before, &after, &VaultListChanges::default())
            .unwrap_err();
        assert!(matches!(err, UprivError::VaultSettingsBusy { .. }));
    }

    #[test]
    fn id_change_is_migration_error_even_when_open() {
        let (_tmp, root) = data_folder_with(&[]);
        let settings = sample_settings("notes", "Notes");
        create_vault(&root, settings, b"pass-word-ok", FAST_KDF).expect("create");
        open_vault(&root, "notes", b"pass-word-ok").expect("open");
        let dir = root.vault_dir("notes").unwrap();
        let mut after = crate::settings::load_vault_settings(&dir).unwrap();
        after.vault.id = "other".into();
        let err = save_vault_settings_checked(&root, "notes", &after, &VaultListChanges::default())
            .unwrap_err();
        assert!(
            matches!(err, UprivError::VaultSettingsInvalid { .. }),
            "id change must not surface as vault_settings_busy: {err:?}"
        );
        close_vault(&root, "notes").expect("close");
    }

    #[test]
    fn unlock_gate_blocks_quiet_target() {
        let dir = std::path::PathBuf::from(format!(
            "/upriv-test-edit-policy-unlock-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let (held_tx, held_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel::<()>();
        let join = std::thread::spawn(move || {
            let _ = with_unlock_lock(|| {
                held_tx.send(()).expect("signal held");
                let _ = release_rx.recv_timeout(Duration::from_secs(5));
                Ok(())
            });
        });
        // Tests running beside this one take the same gate.
        held_rx.recv().expect("unlock gate held");
        let before = sample_settings("x", "X");
        let mut after = before.clone();
        after.unlocked_folder.when_encrypted = crate::folder_list::unlocked::EncryptedSwitch::On;
        let err = refuse_settings_save_if_busy(&dir, &before, &after, &VaultListChanges::default())
            .unwrap_err();
        assert!(matches!(err, UprivError::VaultSettingsBusy { .. }));
        let _ = release_tx.send(());
        join.join().expect("unlock thread");
    }

    #[test]
    fn a_preparing_vault_refuses_a_settings_save() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .expect("create");
        let dir = root.vault_dir("notes").unwrap();
        let before = crate::settings::load_vault_settings(&dir).unwrap();
        let _preparing = PreparingGuard::enter_exclusive(&dir).unwrap();
        let mut after = before.clone();
        after.vault.order = 42;
        let err = save_vault_settings_checked(&root, "notes", &after, &VaultListChanges::default())
            .unwrap_err();
        assert!(matches!(err, UprivError::VaultBusy));
        let saved = crate::settings::load_vault_settings(&dir).unwrap();
        assert_eq!(saved.vault.order, before.vault.order);
    }

    #[test]
    fn a_held_directory_lock_refuses_a_settings_save() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .expect("create");
        let dir = root.vault_dir("notes").unwrap();
        let (held_tx, held_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel::<()>();
        let locked = dir.clone();
        let join = std::thread::spawn(move || {
            with_vault_dir_lock(&locked, || {
                held_tx.send(()).expect("signal held");
                let _ = release_rx.recv_timeout(Duration::from_secs(5));
                Ok(())
            })
        });
        held_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("directory lock held");
        let mut after = crate::settings::load_vault_settings(&dir).unwrap();
        after.vault.order = 42;
        let err = save_vault_settings_checked(&root, "notes", &after, &VaultListChanges::default())
            .unwrap_err();
        assert!(matches!(err, UprivError::VaultBusy));
        let _ = release_tx.send(());
        join.join().expect("lock thread").expect("directory lock");
        let saved = crate::settings::load_vault_settings(&dir).unwrap();
        assert_ne!(saved.vault.order, 42);
    }

    #[test]
    fn a_settings_save_keeps_password_changed_at() {
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .expect("create");
        let dir = root.vault_dir("notes").unwrap();
        let mut disk = crate::settings::load_vault_settings(&dir).unwrap();
        disk.security.password_changed_at = Some("2026-01-02T00:00:00.000Z".into());
        crate::settings::save_vault_settings(&dir, &disk).unwrap();
        let mut after = crate::settings::load_vault_settings(&dir).unwrap();
        after.vault.order = 7;
        after.security.password_changed_at = None;
        save_vault_settings_checked(&root, "notes", &after, &VaultListChanges::default()).unwrap();
        let saved = crate::settings::load_vault_settings(&dir).unwrap();
        assert_eq!(saved.vault.order, 7);
        assert_eq!(
            saved.security.password_changed_at.as_deref(),
            Some("2026-01-02T00:00:00.000Z")
        );
    }

    #[test]
    fn invalid_list_change_does_not_seal_confirm_toggle() {
        if this_device().id.is_none() {
            return;
        }
        let (_tmp, root) = data_folder_with(&[]);
        create_vault(
            &root,
            sample_settings("notes", "Notes"),
            b"pass-word-ok",
            FAST_KDF,
        )
        .expect("create");
        open_vault(&root, "notes", b"pass-word-ok").expect("open");
        let dir = root.vault_dir("notes").unwrap();
        let mut after = crate::settings::load_vault_settings(&dir).unwrap();
        assert!(after.unlocked_folder.confirm_changes);
        after.unlocked_folder.confirm_changes = false;
        let bad_row = crate::folder_list::Row {
            number: 1,
            name: String::new(),
            path: "relative/folder".into(),
            id: None,
        };
        let err =
            save_vault_settings_checked(&root, "notes", &after, &this_device_rows(vec![bad_row]))
                .unwrap_err();
        assert!(matches!(err, UprivError::FolderPathRefused { .. }));

        let still_asking = crate::session::with_open_session(&dir, |s| Ok(s.index.confirm_changes))
            .expect("open session");
        assert!(
            still_asking,
            "rejected list change must not seal confirm_changes"
        );
        close_vault(&root, "notes").expect("close");
        let saved = crate::settings::load_vault_settings(&dir).unwrap();
        assert!(saved.unlocked_folder.confirm_changes);
    }
}
