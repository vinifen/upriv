//! The name of a listed folder, which the folder itself holds
//! ([`crate::folder_list::folder_file`]). A name the person gives goes into
//! the folder before its list is saved, so every other list that leads there
//! shows it too, and a status says what the folder answers.

use std::path::PathBuf;

use serde::Serialize;

use crate::device::this_device;
use crate::error::UprivError;
use crate::folder_list::folder_file::{self, set_name};
use crate::folder_list::{FixedChoice, GroupChange, ListChanges, ListKind};
use crate::folder_probe::{within_limit, CheckKind, FolderState, FOLDER_STATUS_CHECK_LIMIT};
use crate::host_fs::HostFsQuery;
use crate::logging::{log_event, LogLevel};

/// A folder that did not take the name the person gave it, and keeps its own.
/// The rest of the save went through.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnchangedName {
    /// The row's path.
    pub path: String,
    pub reason: FolderState,
}

/// Why the name of a folder cannot change now.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum NameLock {
    /// Upriv used the folder, which does not answer.
    Away,
    /// A newer Upriv wrote its file.
    TooNew,
}

/// What a status says of the name of a row's folder.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderNameStatus {
    /// The name the folder decides, empty for one named so. `None` while
    /// what the list keeps stands.
    pub text: Option<String>,
    pub locked: Option<NameLock>,
    /// For a folder with no name yet: that of the other folder Upriv made in
    /// the same place.
    pub suggested: Option<String>,
}

/// The folder Upriv makes in a row, where it is now.
#[derive(Debug, Clone)]
pub(super) struct NamedFolder {
    pub upriv_folder: PathBuf,
    /// Whether the row answers.
    pub state: FolderState,
    /// The row used the folder: what the file says stands, a name it does not
    /// have too.
    pub used: bool,
}

impl NamedFolder {
    /// `sibling` names the other folder Upriv makes in the same place, whose
    /// name is suggested.
    pub(super) fn status(&self, sibling: Option<&str>) -> FolderNameStatus {
        let away = FolderNameStatus {
            locked: self.used.then_some(NameLock::Away),
            ..FolderNameStatus::default()
        };
        if self.state.is_away() {
            return away;
        }
        let (at, used) = (self.upriv_folder.clone(), self.used);
        let sibling = sibling.and_then(|name| Some(at.parent()?.join(name)));
        let kind = CheckKind::of("folder_name", format!("{used}"));
        within_limit(
            &self.upriv_folder,
            kind,
            FOLDER_STATUS_CHECK_LIMIT,
            move || {
                let text = match folder_file::read(&at) {
                    Ok(file) => file.map(|file| file.name),
                    Err(UprivError::FileTooNew { .. }) => {
                        return FolderNameStatus {
                            locked: Some(NameLock::TooNew),
                            ..FolderNameStatus::default()
                        }
                    }
                    Err(_) => None,
                }
                .filter(|name| used || !name.is_empty());
                let suggested = sibling
                    .filter(|_| text.is_none())
                    .and_then(|sibling| folder_file::read(&sibling).ok().flatten())
                    .map(|file| file.name)
                    .filter(|name| !name.is_empty());
                FolderNameStatus {
                    text,
                    locked: None,
                    suggested,
                }
            },
        )
        .unwrap_or(away)
    }

    /// Give the folder `name`. One that is not there yet takes it from the
    /// row, at its first use.
    fn take(&self, kind: ListKind, name: &str) -> Result<(), FolderState> {
        if self.state.is_away() {
            return if self.used { Err(self.state) } else { Ok(()) };
        }
        let (at, name) = (self.upriv_folder.clone(), name.to_string());
        let check = CheckKind::of("folder_name_change", name.clone());
        within_limit(
            &self.upriv_folder,
            check,
            FOLDER_STATUS_CHECK_LIMIT,
            move || {
                if !at.host_is_dir() {
                    return Ok(());
                }
                set_name(&at, kind, &name).map_err(|error| FolderState::of_failure(&error))
            },
        )
        .unwrap_or(Err(FolderState::NotResponding))
    }
}

/// Write each name the person gave a row of this device into its folder,
/// which `find` finds by the row's path; a row with none keeps its name in
/// the list. A name a folder did not take leaves
/// `changes`, so the row keeps the one it has, and the answer says why. The
/// caller checked `changes` and holds no lock of the file they go to.
pub(super) fn name_folders<F: FixedChoice>(
    changes: &mut ListChanges<F>,
    find: impl Fn(&str) -> Option<NamedFolder>,
) -> Vec<UnchangedName> {
    let mut unchanged = Vec::new();
    let here = this_device().id.as_ref();
    let change = here.and_then(|id| changes.groups.get_mut(id));
    let Some(GroupChange {
        rows: Some(rows),
        renamed,
        ..
    }) = change
    else {
        return unchanged;
    };
    renamed.retain(|number| {
        let Some(row) = rows.iter_mut().find(|row| row.number == *number) else {
            return false;
        };
        let path = crate::paths::stored::expand_here(row.path.trim()).unwrap_or_default();
        let Some(folder) = find(&path) else {
            return true;
        };
        let Err(reason) = folder.take(F::LIST, &row.name) else {
            return true;
        };
        // What a new row keeps; the list has the name of a saved one.
        row.name = folder.status(None).text.unwrap_or_default();
        log_event(
            LogLevel::Warn,
            "folder_name_failed",
            &[
                ("list", F::LIST.as_str()),
                ("row", &number.to_string()),
                ("reason", reason.as_str()),
            ],
        );
        unchanged.push(UnchangedName { path, reason });
        false
    });
    unchanged
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    use crate::folder_list::unlocked::VaultUnlockedChoice;
    use crate::folder_list::{Choice, DeviceGroup, Row, FOLDER_FILE_NAME, UNLOCKED_FOLDER_NAME};
    use crate::paths::DataFolder;
    use crate::settings::{
        load_app_settings_at, load_vault_settings, save_app_settings_at, AppListChanges,
        ListsSaved, VaultListChanges,
    };
    use crate::test_support::{
        data_folder_with, made_upriv_unlocked, quiet_settings, save_vault_lists, VaultSpec,
        FAST_KDF,
    };
    use crate::vault::{create_vault, folder_status, StatusList};

    fn row(number: u32, name: &str, path: &Path, id: Option<&str>) -> Row {
        Row {
            number,
            name: name.into(),
            path: path.display().to_string(),
            id: id.map(str::to_string),
        }
    }

    /// Rows sent by a save, of which the person named `renamed`.
    fn sent<F: FixedChoice>(rows: Vec<Row>, renamed: &[u32]) -> ListChanges<F> {
        let mut changes = ListChanges::default();
        changes.groups.insert(
            this_device().id.clone().expect("a device ID"),
            GroupChange {
                next_number: Some(rows.iter().map(|row| row.number).max().unwrap_or(0) + 1),
                rows: Some(rows),
                renamed: renamed.to_vec(),
                ..GroupChange::default()
            },
        );
        changes
    }

    /// The lists of the app and of the vault `notes` both hold the unlocked
    /// folders `rows`.
    fn both_lists_with(rows: &[Row]) -> (tempfile::TempDir, DataFolder) {
        let (tmp, root) = data_folder_with(&[VaultSpec::encrypted("notes", "Notes", 1)]);
        let vault_dir = root.vault_dir("notes").unwrap();
        let mut settings = load_vault_settings(&vault_dir).unwrap();
        let next_number = rows.len() as u32 + 1;
        settings.unlocked_folder.devices.set_here(DeviceGroup {
            rows: rows.to_vec(),
            next_number,
            ..DeviceGroup::for_device(this_device())
        });
        crate::settings::save_vault_settings(&vault_dir, &settings).unwrap();
        let mut app = load_app_settings_at(root.root()).unwrap().settings;
        app.unlocked_folders.devices.set_here(DeviceGroup {
            rows: rows.to_vec(),
            next_number,
            ..DeviceGroup::for_device(this_device())
        });
        let text = crate::settings::serialize_app_settings_toml(&app).unwrap();
        std::fs::write(root.upriv_dir().join("app_settings.toml"), text).unwrap();
        (tmp, root)
    }

    fn save_vault_rows(root: &DataFolder, rows: Vec<Row>, renamed: &[u32]) -> ListsSaved {
        let lists = VaultListChanges {
            unlocked_folder: sent(rows, renamed),
            ..VaultListChanges::default()
        };
        save_vault_lists(root, "notes", &lists).unwrap()
    }

    fn vault_rows(root: &DataFolder) -> Vec<Row> {
        let settings = load_vault_settings(root.vault_dir("notes").unwrap()).unwrap();
        let devices = settings.unlocked_folder.devices;
        devices.rows_here(this_device()).to_vec()
    }

    fn name_of(root: &DataFolder, vault_id: Option<&str>, folder: &Path) -> FolderNameStatus {
        let path = folder.display().to_string();
        folder_status(root, StatusList::UnlockedFolder, &path, vault_id).name
    }

    fn said(name: &str) -> FolderNameStatus {
        FolderNameStatus {
            text: Some(name.into()),
            ..FolderNameStatus::default()
        }
    }

    #[test]
    fn a_new_name_goes_into_the_folder_and_every_list_shows_it() {
        let drive = tempfile::tempdir().unwrap();
        let upriv_folder = drive.path().join(UNLOCKED_FOLDER_NAME);
        let id = made_upriv_unlocked(&upriv_folder);
        let old = row(1, "Old copy", drive.path(), Some(&id));
        let (_tmp, root) = both_lists_with(std::slice::from_ref(&old));
        set_name(&upriv_folder, ListKind::UnlockedFolder, "HD").unwrap();
        for vault_id in [None, Some("notes")] {
            assert_eq!(name_of(&root, vault_id, drive.path()), said("HD"));
        }

        let mut named = old.clone();
        named.name = " Black drive ".into();
        let saved = save_vault_rows(&root, vec![named], &[1]);
        assert!(saved.unchanged_names.is_empty());
        assert_eq!(vault_rows(&root)[0].name, "Black drive");
        for vault_id in [None, Some("notes")] {
            assert_eq!(name_of(&root, vault_id, drive.path()), said("Black drive"));
        }

        // Erased stays erased, whatever a list keeps.
        let mut unnamed = old;
        unnamed.name.clear();
        save_vault_rows(&root, vec![unnamed], &[1]);
        for vault_id in [None, Some("notes")] {
            assert_eq!(name_of(&root, vault_id, drive.path()), said(""));
        }
    }

    #[test]
    fn an_edit_that_names_nothing_leaves_the_name_of_the_folder() {
        let (first, second) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let upriv_folder = second.path().join(UNLOCKED_FOLDER_NAME);
        made_upriv_unlocked(&upriv_folder);
        set_name(&upriv_folder, ListKind::UnlockedFolder, "HD").unwrap();
        let (_tmp, root) = both_lists_with(&[row(1, "Saved", first.path(), None)]);

        let edited = row(1, "Old copy", second.path(), None);
        save_vault_rows(&root, vec![edited], &[]);
        let expected = row(1, "Saved", second.path(), None);
        assert_eq!(vault_rows(&root), [expected]);
        assert_eq!(name_of(&root, Some("notes"), second.path()), said("HD"));
    }

    #[test]
    fn a_new_vault_names_the_folders_the_person_named_while_making_it() {
        let (typed, left) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        for drive in [&typed, &left] {
            let upriv_folder = drive.path().join(UNLOCKED_FOLDER_NAME);
            made_upriv_unlocked(&upriv_folder);
            set_name(&upriv_folder, ListKind::UnlockedFolder, "HD").unwrap();
        }
        let (_tmp, root) = data_folder_with(&[]);
        let mut settings = quiet_settings("notes", "Notes");
        settings.unlocked_folder.devices.set_here(DeviceGroup {
            rows: vec![
                row(1, "Black drive", typed.path(), None),
                row(2, "", left.path(), None),
            ],
            next_number: 3,
            ..DeviceGroup::for_device(this_device())
        });
        create_vault(&root, settings, b"secret", FAST_KDF).unwrap();
        let name = |folder: &Path| name_of(&root, Some("notes"), folder);
        assert_eq!(name(typed.path()), said("Black drive"));
        assert_eq!(name(left.path()), said("HD"));
    }

    #[test]
    fn a_folder_not_there_yet_takes_its_name_at_its_first_use() {
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = both_lists_with(&[]);
        let saved = save_vault_rows(&root, vec![row(1, "HD", drive.path(), None)], &[1]);
        assert!(saved.unchanged_names.is_empty());
        assert_eq!(vault_rows(&root)[0].name, "HD");
        assert!(!drive.path().join(UNLOCKED_FOLDER_NAME).exists());
        assert_eq!(
            name_of(&root, Some("notes"), drive.path()),
            FolderNameStatus::default()
        );

        // So does one that left with its last open vault.
        let used = row(1, "Files", drive.path(), Some(&"0".repeat(32)));
        save_vault_rows(&root, vec![used], &[1]);
        assert_eq!(vault_rows(&root)[0].name, "Files");

        // A drive that is away too, while the row never used it.
        let gone = drive.path().join("gone");
        let rows = vec![
            row(1, "HD", drive.path(), None),
            row(2, "Away", &gone, None),
        ];
        let saved = save_vault_rows(&root, rows, &[2]);
        assert!(saved.unchanged_names.is_empty());
        assert_eq!(vault_rows(&root)[1].name, "Away");
        assert_eq!(name_of(&root, Some("notes"), &gone).locked, None);
    }

    /// The rest of the save goes through, the answer names the folder and why,
    /// and a new row keeps the name the folder has.
    #[test]
    fn a_folder_that_does_not_take_a_name_keeps_its_own() {
        let newer = tempfile::tempdir().unwrap();
        let away = newer.path().join("away");
        let upriv_folder = newer.path().join(UNLOCKED_FOLDER_NAME);
        std::fs::create_dir(&upriv_folder).unwrap();
        let text = "format_version = 99\n";
        std::fs::write(upriv_folder.join(FOLDER_FILE_NAME), text).unwrap();
        let saved_row = row(1, "Kept", &away, Some(&"0".repeat(32)));
        let (_tmp, root) = both_lists_with(std::slice::from_ref(&saved_row));

        let locked = |path: &Path| name_of(&root, Some("notes"), path).locked;
        assert_eq!(locked(&away), Some(NameLock::Away));
        assert_eq!(locked(newer.path()), Some(NameLock::TooNew));

        let mut lists = VaultListChanges {
            unlocked_folder: sent(
                vec![
                    row(1, "Refused", &away, None),
                    row(2, "Refused too", newer.path(), None),
                ],
                &[1, 2],
            ),
            ..VaultListChanges::default()
        };
        let group = lists.unlocked_folder.groups.values_mut().next().unwrap();
        let order = vec![
            Choice::Row(2),
            Choice::Fixed(VaultUnlockedChoice::Inherit),
            Choice::Row(1),
        ];
        group.order = Some(order.clone());
        let saved = save_vault_lists(&root, "notes", &lists).unwrap();
        assert_eq!(
            saved.unchanged_names,
            [
                UnchangedName {
                    path: away.display().to_string(),
                    reason: FolderState::Missing,
                },
                UnchangedName {
                    path: newer.path().display().to_string(),
                    reason: FolderState::Other,
                },
            ]
        );
        assert_eq!(
            vault_rows(&root),
            [row(2, "", newer.path(), None), saved_row]
        );
        let settings = load_vault_settings(root.vault_dir("notes").unwrap()).unwrap();
        let group = settings
            .unlocked_folder
            .devices
            .here(this_device())
            .unwrap();
        assert_eq!(group.order, order);
        let kept = std::fs::read_to_string(upriv_folder.join(FOLDER_FILE_NAME)).unwrap();
        assert_eq!(kept, text);
    }

    #[test]
    fn a_save_that_is_refused_names_no_folder() {
        let drive = tempfile::tempdir().unwrap();
        let upriv_folder = drive.path().join(UNLOCKED_FOLDER_NAME);
        let id = made_upriv_unlocked(&upriv_folder);
        let saved = row(1, "", drive.path(), Some(&id));
        let (_tmp, root) = both_lists_with(std::slice::from_ref(&saved));
        let mut named = saved;
        named.name = "HD".into();
        let lists = AppListChanges {
            unlocked_folders: sent(vec![named, row(2, "", Path::new("relative"), None)], &[1]),
            ..AppListChanges::default()
        };
        let settings = load_app_settings_at(root.root()).unwrap().settings;
        assert!(save_app_settings_at(root.root(), &settings, &lists).is_err());
        let file = folder_file::read(&upriv_folder).unwrap().unwrap();
        assert_eq!(file.name, "");
    }

    #[test]
    fn a_folder_with_no_name_is_offered_the_one_of_the_folder_beside_it() {
        let drive = tempfile::tempdir().unwrap();
        let (_tmp, root) = both_lists_with(&[]);
        let backups = drive.path().join(crate::folder_list::BACKUPS_FOLDER_NAME);
        std::fs::create_dir(&backups).unwrap();
        let kept = folder_file::Kept {
            id: None,
            name: "HD",
        };
        folder_file::ensure(&backups, ListKind::BackupFolder, kept).unwrap();
        let status = name_of(&root, None, drive.path());
        assert_eq!((status.text, status.suggested), (None, Some("HD".into())));

        let upriv_folder = drive.path().join(UNLOCKED_FOLDER_NAME);
        made_upriv_unlocked(&upriv_folder);
        let status = name_of(&root, None, drive.path());
        assert_eq!((status.text, status.suggested), (None, Some("HD".into())));
        set_name(&upriv_folder, ListKind::UnlockedFolder, "Files").unwrap();
        assert_eq!(name_of(&root, None, drive.path()), said("Files"));
    }
}
