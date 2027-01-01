//! `vault_unlocked_destination`: where an unlock would put a vault's files on
//! this device, found before the password.
//!
//! It walks the vault's unlocked folders the way the open walks them for
//! plain text, or the attach for an encrypted vault's mount, checks each
//! place the same way, and makes nothing. The folder lists live in files no
//! vault key protects, so the folder is shown, not sealed: the unlock window
//! and the Storage screen name it before the password.

use std::path::PathBuf;

use serde::Serialize;

use crate::error::{Result, UprivError};
use crate::folder_list::unlocked::UnlockedPlace;
use crate::folder_list::{Skipped, Walk};
use crate::folder_probe::FolderState;
use crate::host_fs::path_text;
use crate::paths::DataFolder;
use crate::settings::load_vault_settings;
use crate::store::VaultStorageMode;

use super::plain::{classify_folder, PlainFolderClass};

/// Where an unlock would put the files.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub enum UnlockedDestination {
    /// No folder is wanted: an encrypted vault whose unlocked folder is off,
    /// or a device that mounts none.
    Off,
    /// A folder is wanted and this device's lists name none.
    Unset,
    /// The first folder of the list that works. `class` says where it
    /// physically is, and `skipped` why the first of the list is not used.
    Folder {
        path: String,
        class: PlainFolderClass,
        #[serde(skip_serializing_if = "Option::is_none")]
        skipped: Option<Skipped>,
    },
    /// No folder of the list works. `path` and `reason` are the first one's.
    Unavailable { path: String, reason: FolderState },
}

impl UnlockedDestination {
    /// What `walk` down `chain` landed on: a vault's folder.
    pub(super) fn of(
        root: &DataFolder,
        chain: &[UnlockedPlace],
        walk: Walk<PathBuf, UprivError>,
    ) -> Result<Self> {
        Ok(match walk {
            Walk::Works {
                value: folder,
                skipped,
                ..
            } => Self::Folder {
                path: path_text(&folder),
                class: classify_folder(&folder),
                skipped: skipped.map(|reason| Skipped {
                    choice: chain[0].choice_name(),
                    reason,
                }),
            },
            Walk::Stopped(error) => return Err(error),
            Walk::Unavailable(Some(reason)) => Self::Unavailable {
                path: path_text(&chain[0].upriv_folder(root.root())),
                reason,
            },
            Walk::Unavailable(None) => Self::Unset,
        })
    }
}

/// Where an unlock of `vault_id` in `mode` would put its files. A leftover
/// plain-text folder, an unknown device for plain text, and a vault error are
/// the errors the open would answer.
pub fn unlocked_destination(
    root: &DataFolder,
    vault_id: &str,
    mode: VaultStorageMode,
) -> Result<UnlockedDestination> {
    let settings = load_vault_settings(root.vault_dir(vault_id)?)?;
    match mode {
        VaultStorageMode::PlainText => super::plain::plain_destination(root, vault_id, &settings),
        VaultStorageMode::Encrypted => super::unlocked_folder::mount_destination(root, &settings),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::folder_list::unlocked::EncryptedSwitch;
    use crate::folder_list::UNLOCKED_FOLDER_NAME;
    use crate::test_support::{data_folder_with, quiet_settings, unlocked_rows, FAST_KDF};
    use crate::vault::create_vault;

    /// A closed vault `notes` whose unlocked folder row on this device is
    /// `<tmp>/places`, made with `edit` applied to its settings.
    fn notes(
        edit: impl FnOnce(&mut crate::settings::VaultSettings),
    ) -> (tempfile::TempDir, DataFolder, std::path::PathBuf) {
        let (tmp, root) = data_folder_with(&[]);
        let places = tmp.path().join("places");
        crate::host_fs::create_dir_all(&places).unwrap();
        let mut settings = quiet_settings("notes", "Notes");
        unlocked_rows(&mut settings, &[&places]);
        edit(&mut settings);
        create_vault(&root, settings, b"pass-word-ok", FAST_KDF).unwrap();
        (tmp, root, places)
    }

    fn folder_of(answer: UnlockedDestination) -> String {
        match answer {
            UnlockedDestination::Folder { path, .. } => path,
            other => panic!("a folder, not {other:?}"),
        }
    }

    #[test]
    fn the_plain_text_answer_is_the_folder_the_open_fills_and_nothing_is_made() {
        let (_tmp, root, places) = notes(|_| {});
        let path =
            folder_of(unlocked_destination(&root, "notes", VaultStorageMode::PlainText).unwrap());
        let folder = places.join(UNLOCKED_FOLDER_NAME).join("notes");
        assert_eq!(path, folder.display().to_string());
        assert!(!places.join(UNLOCKED_FOLDER_NAME).exists());
    }

    #[test]
    fn an_encrypted_vault_with_its_folder_off_wants_none() {
        let (_tmp, root, _places) = notes(|settings| {
            settings.unlocked_folder.when_encrypted = EncryptedSwitch::Off;
        });
        assert_eq!(
            unlocked_destination(&root, "notes", VaultStorageMode::Encrypted).unwrap(),
            UnlockedDestination::Off
        );
    }

    #[cfg(any(target_os = "linux", windows))]
    #[test]
    fn an_encrypted_vault_with_its_folder_on_names_the_mount_point_and_makes_nothing() {
        let (_tmp, root, places) = notes(|settings| {
            settings.unlocked_folder.when_encrypted = EncryptedSwitch::On;
        });
        let path =
            folder_of(unlocked_destination(&root, "notes", VaultStorageMode::Encrypted).unwrap());
        let mount_point = places.join(UNLOCKED_FOLDER_NAME).join("notes");
        assert_eq!(path, mount_point.display().to_string());
        assert!(!places.join(UNLOCKED_FOLDER_NAME).exists());
    }

    #[cfg(any(target_os = "linux", windows))]
    #[test]
    fn a_folder_wanted_and_none_chosen_is_unset() {
        let (_tmp, root, _places) = notes(|settings| {
            settings.unlocked_folder = crate::folder_list::unlocked::VaultUnlockedFolder {
                when_encrypted: EncryptedSwitch::On,
                confirm_changes: true,
                devices: Default::default(),
            };
        });
        assert_eq!(
            unlocked_destination(&root, "notes", VaultStorageMode::Encrypted).unwrap(),
            UnlockedDestination::Unset
        );
        assert_eq!(
            unlocked_destination(&root, "notes", VaultStorageMode::PlainText).unwrap(),
            UnlockedDestination::Unset
        );
    }

    #[test]
    fn a_chain_where_no_folder_answers_is_unavailable() {
        let (_tmp, root, places) = notes(|_| {});
        crate::host_fs::remove_dir_all(&places).unwrap();
        assert!(matches!(
            unlocked_destination(&root, "notes", VaultStorageMode::PlainText).unwrap(),
            UnlockedDestination::Unavailable { .. }
        ));
    }
}
