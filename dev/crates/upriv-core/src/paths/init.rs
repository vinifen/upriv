//! Make and open a data folder: `.upriv`, its settings, and its standard
//! folders.
//!
//! A folder named `.upriv`, or a link to one, is a data folder whatever it
//! holds: a missing or quarantined `app_settings.toml` is written
//! again with its defaults when the data folder comes into use. An entry
//! named `.upriv` that is not a folder is not Upriv's: it is never touched,
//! and no data folder is made beside it.

use crate::host_fs::HostFsQuery;
use std::path::Path;

use serde::Serialize;

use crate::error::{Result, UprivError};
use crate::paths::{DataFolder, APP_SETTINGS_REL, DATA_FOLDER_README};
use crate::settings::{serialize_app_settings_toml, AppSettings};

/// What the person chose before there was a data folder, which its
/// `app_settings.toml` starts with. Applied only when a data folder is made, or
/// its missing settings are written again; never to a data folder whose
/// settings read.
#[derive(Debug, Clone, Default)]
pub struct InitialAppSettings {
    /// UI locale (`en` | `pt-BR` | `es`). `None` / empty / whitespace-only →
    /// keep the built-in `"en"` default.
    pub locale: Option<String>,
}

/// What a folder holds, once it answers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DataFolderContent {
    /// A data folder: `.upriv` is a folder, or a link to one, with no delete mark.
    Valid,
    /// `.upriv` is a folder whose delete started (`.upriv/deleting.json`).
    Deleting,
    /// No `.upriv` yet: choosing the folder makes one.
    Empty,
    /// An entry named `.upriv` that is not a folder: not Upriv's, so it is
    /// left as it is, and no data folder is made beside it.
    Unrecognized,
    /// A `.upriv` that does not read: itself, its vaults, or its settings
    /// ([`inspect_data_folder_at`]).
    Unreadable,
}

impl DataFolderContent {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Valid => "valid",
            Self::Deleting => "deleting",
            Self::Empty => "empty",
            Self::Unrecognized => "unrecognized",
            Self::Unreadable => "unreadable",
        }
    }
}

/// Kind of `path` after following a symlink, `None` when it does not exist.
/// Any other failure stays an I/O error so an unreachable folder is not read
/// as a missing one.
fn entry_kind_or_absent(path: &Path) -> Result<Option<crate::host_fs::EntryKind>> {
    use crate::host_fs::EntryKind;

    let absent = |error: &std::io::Error| error.kind() == std::io::ErrorKind::NotFound;
    match crate::host_fs::entry_kind(path) {
        Ok(EntryKind::Symlink) => match crate::host_fs::metadata(path) {
            Ok(meta) if meta.is_dir() => Ok(Some(EntryKind::Dir)),
            Ok(meta) if meta.is_file() => Ok(Some(EntryKind::File)),
            Ok(_) => Ok(Some(EntryKind::Symlink)),
            Err(error) if absent(&error) => Ok(Some(EntryKind::Symlink)),
            Err(error) => Err(error.into()),
        },
        Ok(kind) => Ok(Some(kind)),
        Err(error) if absent(&error) => Ok(None),
        Err(error) => Err(error.into()),
    }
}

/// What `dir` holds. An I/O error that is not absence is an error. Every
/// request asks this, so it looks at `.upriv` alone.
///
/// A `.upriv` folder is listed as well: a phone's storage-access bridge
/// answers a lookup from the documents it found before, and only a listing
/// asks the provider again, so a `.upriv` removed outside Upriv reads as gone.
/// That same listing spots `.upriv/deleting.json` in one call.
pub(crate) fn content_of(dir: &Path) -> Result<DataFolderContent> {
    let marker = dir.join(".upriv");
    Ok(match entry_kind_or_absent(&marker)? {
        None => DataFolderContent::Empty,
        Some(crate::host_fs::EntryKind::Dir) => match crate::host_fs::read_dir(&marker) {
            Ok(entries) => {
                for entry in entries {
                    let entry = entry?;
                    if entry.file_name() == crate::vault::DELETING_MARK_FILE {
                        return Ok(DataFolderContent::Deleting);
                    }
                }
                DataFolderContent::Valid
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => DataFolderContent::Empty,
            Err(error) if error.kind() == std::io::ErrorKind::NotADirectory => {
                DataFolderContent::Unrecognized
            }
            Err(error) => return Err(error.into()),
        },
        Some(_) => DataFolderContent::Unrecognized,
    })
}

/// Check that `dir` is a data folder: its `.upriv` is a folder. Reads no
/// file and writes nothing. Missing, or an entry that is not a folder, is
/// [`UprivError::DataFolderNotFound`].
pub fn validate_data_folder(dir: impl AsRef<Path>) -> Result<()> {
    let dir = dir.as_ref();
    match content_of(dir)? {
        DataFolderContent::Valid => Ok(()),
        _ => Err(UprivError::DataFolderNotFound(dir.join(APP_SETTINGS_REL))),
    }
}

/// What `dir` holds, asked once for each opening and each row's status. A
/// data folder whose vaults cannot be listed, or whose settings cannot be
/// read, is [`DataFolderContent::Unreadable`]: opening it would leave the
/// person with no vaults on the screen.
pub fn inspect_data_folder_at(dir: impl AsRef<Path>) -> DataFolderContent {
    let dir = dir.as_ref();
    match content_of(dir) {
        Ok(DataFolderContent::Valid) if !reads(dir) => DataFolderContent::Unreadable,
        Ok(content) => content,
        Err(_) => DataFolderContent::Unreadable,
    }
}

/// Whether the vaults of the data folder in `dir` can be listed and its
/// settings read. One of them missing is no failure: the opening makes it.
fn reads(dir: &Path) -> bool {
    let reads_or_missing = |read: std::io::Result<()>| match read {
        Ok(()) => true,
        Err(error) => error.kind() == std::io::ErrorKind::NotFound,
    };
    let vaults = crate::host_fs::read_dir(DataFolder::new(dir).vaults_dir())
        .and_then(|mut entries| entries.try_for_each(|entry| entry.map(drop)));
    reads_or_missing(vaults)
        && reads_or_missing(crate::host_fs::read(dir.join(APP_SETTINGS_REL)).map(drop))
}

/// The folders every data folder holds. `upriv-unlocked/` is made only when a
/// vault opens into it: it must not appear as an unexplained folder.
const STANDARD_DIRS: [&str; 3] = [".upriv/vaults", ".upriv/logs", ".upriv/runtime"];

fn ensure_standard_dirs(dir: &Path) -> Result<()> {
    for relative in STANDARD_DIRS {
        crate::host_fs::create_dir_all_private(dir.join(relative))?;
    }
    Ok(())
}

/// Take back the data folder that [`open_or_initialize_data_folder`] made in
/// `dir` when the work that made it then fails: its empty folders, its
/// `app_settings.toml` and `.upriv-folder.toml`, then `.upriv`, and the README
/// beside it while it holds Upriv's text. A folder that holds anything else
/// stays, and so does everything above it.
pub(crate) fn take_back_new_data_folder(dir: &Path) {
    let gone = |relative: &str| match crate::host_fs::remove_dir(dir.join(relative)) {
        Ok(()) => true,
        Err(error) => error.kind() == std::io::ErrorKind::NotFound,
    };
    if !STANDARD_DIRS.into_iter().all(gone) {
        return;
    }
    let folder_file = crate::folder_list::FOLDER_FILE_NAME;
    let _ = crate::host_fs::remove_file(dir.join(".upriv").join(folder_file));
    let _ = crate::host_fs::remove_file(dir.join(APP_SETTINGS_REL));
    if crate::host_fs::remove_dir(dir.join(".upriv")).is_err() {
        return;
    }
    let _ = DATA_FOLDER_README.remove_from(dir);
}

/// Result of [`open_or_initialize_data_folder`].
#[derive(Debug)]
pub struct OpenedDataFolder {
    pub root: DataFolder,
    /// True when this call made `.upriv`.
    pub created: bool,
}

/// Open the data folder in `dir`, or make one there when it holds no
/// `.upriv`. A data folder whose `app_settings.toml` is missing or quarantined
/// gets its defaults, from `initial`; one whose settings read is not written.
/// A folder marked with `.upriv/deleting.json` is
/// [`UprivError::DataFolderDeleting`], and an entry named `.upriv` that is not
/// a folder is [`UprivError::DataFolderUnrecognized`]; neither writes anything.
pub fn open_or_initialize_data_folder(
    dir: impl AsRef<Path>,
    initial: Option<&InitialAppSettings>,
) -> Result<OpenedDataFolder> {
    let dir = dir.as_ref();
    match content_of(dir)? {
        DataFolderContent::Valid => {
            ensure_standard_dirs(dir)?;
            let root = DataFolder::discover(dir)?;
            crate::settings::write_missing_app_settings(root.root(), initial)?;
            Ok(OpenedDataFolder {
                root,
                created: false,
            })
        }
        DataFolderContent::Deleting => Err(UprivError::DataFolderDeleting(dir.join(".upriv"))),
        DataFolderContent::Empty => Ok(OpenedDataFolder {
            root: initialize_data_folder_with(dir, initial)?,
            created: true,
        }),
        DataFolderContent::Unrecognized => {
            Err(UprivError::DataFolderUnrecognized(dir.join(".upriv")))
        }
        DataFolderContent::Unreadable => Err(UprivError::Io(std::io::Error::other(
            "data folder is unreadable",
        ))),
    }
}

/// Create the standard Upriv layout in `dir` and return the opened
/// [`DataFolder`], with the built-in `"en"` locale.
pub fn initialize_data_folder(dir: impl AsRef<Path>) -> Result<DataFolder> {
    initialize_data_folder_with(dir, None)
}

/// Create the standard Upriv layout in `dir` and return the opened
/// [`DataFolder`]. An `app_settings.toml` that is not there yet is written from
/// `initial`; one already there is not touched. A `.upriv` this call makes gets
/// the README beside it ([`DATA_FOLDER_README`]). A marked
/// folder is [`UprivError::DataFolderDeleting`] and an entry named `.upriv`
/// that is not a folder is [`UprivError::DataFolderUnrecognized`], before
/// anything is written.
pub fn initialize_data_folder_with(
    dir: impl AsRef<Path>,
    initial: Option<&InitialAppSettings>,
) -> Result<DataFolder> {
    let dir = dir.as_ref();
    let made = match content_of(dir)? {
        DataFolderContent::Deleting => {
            return Err(UprivError::DataFolderDeleting(dir.join(".upriv")));
        }
        DataFolderContent::Unrecognized => {
            return Err(UprivError::DataFolderUnrecognized(dir.join(".upriv")));
        }
        DataFolderContent::Empty => true,
        DataFolderContent::Valid | DataFolderContent::Unreadable => false,
    };
    crate::host_fs::create_dir_all(dir)?;
    // Only its owner may enter a new `.upriv`; one already there keeps its mode.
    crate::host_fs::create_dir_all_private(dir.join(".upriv"))?;
    if made {
        DATA_FOLDER_README.write_in(dir);
    }

    let settings_path = dir.join(APP_SETTINGS_REL);
    if !settings_path.host_is_file() {
        let text = serialize_app_settings_toml(&AppSettings::seeded(initial))?;
        crate::paths::write_bytes_atomic(&settings_path, text.as_bytes())?;
    }

    ensure_standard_dirs(dir)?;
    DataFolder::discover(dir)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host_fs::HostFsQuery;
    use crate::paths::{is_data_folder_marker, DataFolder, README_NAME};

    fn settings_text(dir: &Path) -> String {
        crate::host_fs::read_to_string(dir.join(APP_SETTINGS_REL)).unwrap()
    }

    fn write_settings(dir: &Path, text: &str) {
        let path = dir.join(APP_SETTINGS_REL);
        crate::host_fs::create_dir_all(path.parent().unwrap()).unwrap();
        crate::host_fs::write(&path, text).unwrap();
    }

    fn initial_locale(locale: &str) -> InitialAppSettings {
        InitialAppSettings {
            locale: Some(locale.to_string()),
        }
    }

    #[test]
    fn initialize_creates_marker_and_dirs() {
        let dir = tempfile::tempdir().unwrap();
        let root = initialize_data_folder(dir.path()).unwrap();
        assert!(is_data_folder_marker(root.root()));
        assert!(root.vaults_dir().host_is_dir());
        assert!(!root.root().join("upriv-unlocked").host_exists());
        assert!(root.logs_dir().host_is_dir());
        let settings = settings_text(root.root());
        assert!(
            settings.contains("[unlocked_folders]\nwhen_encrypted = false"),
            "initial app_settings.toml must show the encrypted vaults switch, got:\n{settings}"
        );
    }

    #[test]
    fn initialize_does_not_overwrite_settings() {
        let dir = tempfile::tempdir().unwrap();
        write_settings(dir.path(), "[ui]\nlocale = \"es\"\n");
        initialize_data_folder(dir.path()).unwrap();
        assert_eq!(settings_text(dir.path()), "[ui]\nlocale = \"es\"\n");
    }

    #[test]
    fn a_new_data_folder_gets_the_readme_and_one_already_there_does_not() {
        let dir = tempfile::tempdir().unwrap();
        initialize_data_folder(dir.path()).unwrap();
        assert!(DATA_FOLDER_README.is_in(dir.path()));
        let readme = dir.path().join(README_NAME);
        // Upriv never writes it again once it is gone.
        crate::host_fs::remove_file(&readme).unwrap();
        initialize_data_folder(dir.path()).unwrap();
        open_or_initialize_data_folder(dir.path(), None).unwrap();
        assert!(!readme.host_exists());

        let bare = tempfile::tempdir().unwrap();
        crate::host_fs::create_dir_all(bare.path().join(".upriv")).unwrap();
        initialize_data_folder(bare.path()).unwrap();
        assert!(!bare.path().join(README_NAME).host_exists());
    }

    #[test]
    fn a_new_data_folder_is_taken_back_with_its_readme_and_one_holding_more_stays() {
        let dir = tempfile::tempdir().unwrap();
        initialize_data_folder(dir.path()).unwrap();
        take_back_new_data_folder(dir.path());
        assert!(!dir.path().join(".upriv").host_exists());
        assert!(!dir.path().join(README_NAME).host_exists());
        assert!(dir.path().host_is_dir());

        initialize_data_folder(dir.path()).unwrap();
        let vault = dir.path().join(".upriv/vaults/notes");
        crate::host_fs::create_dir_all(&vault).unwrap();
        take_back_new_data_folder(dir.path());
        assert!(vault.host_is_dir());
        assert!(dir.path().join(APP_SETTINGS_REL).host_is_file());
    }

    #[cfg(unix)]
    #[test]
    fn a_new_upriv_is_its_owner_s_alone_and_one_already_there_keeps_its_mode() {
        use std::os::unix::fs::PermissionsExt;
        let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;

        let dir = tempfile::tempdir().unwrap();
        initialize_data_folder(dir.path()).unwrap();
        for relative in [".upriv", ".upriv/vaults", ".upriv/logs", ".upriv/runtime"] {
            assert_eq!(mode(&dir.path().join(relative)), 0o700, "{relative}");
        }

        let shared = tempfile::tempdir().unwrap();
        let upriv = shared.path().join(".upriv");
        std::fs::create_dir(&upriv).unwrap();
        std::fs::set_permissions(&upriv, std::fs::Permissions::from_mode(0o755)).unwrap();
        initialize_data_folder(shared.path()).unwrap();
        assert_eq!(mode(&upriv), 0o755);
    }

    #[test]
    fn a_data_folder_whose_settings_read_is_opened_as_it_is() {
        let dir = tempfile::tempdir().unwrap();
        initialize_data_folder(dir.path()).unwrap();
        let kept = format!("{}\n# kept\n", settings_text(dir.path()));
        write_settings(dir.path(), &kept);

        let opened =
            open_or_initialize_data_folder(dir.path(), Some(&initial_locale("pt-BR"))).unwrap();
        assert!(!opened.created);
        assert_eq!(settings_text(dir.path()), kept);
    }

    #[test]
    fn a_folder_with_no_upriv_gets_one_that_starts_with_the_initial_settings() {
        let dir = tempfile::tempdir().unwrap();
        let opened =
            open_or_initialize_data_folder(dir.path(), Some(&initial_locale("pt-BR"))).unwrap();
        assert!(opened.created);
        assert!(is_data_folder_marker(opened.root.root()));
        assert!(settings_text(dir.path()).contains("locale = \"pt-BR\""));
    }

    #[test]
    fn an_upriv_folder_is_a_data_folder_whatever_it_holds() {
        let dir = tempfile::tempdir().unwrap();
        crate::host_fs::create_dir_all(dir.path().join(".upriv")).unwrap();
        validate_data_folder(dir.path()).unwrap();
        assert_eq!(inspect_data_folder_at(dir.path()), DataFolderContent::Valid);
        assert!(DataFolder::discover(dir.path()).is_ok());
    }

    #[test]
    fn a_missing_or_empty_settings_file_gets_its_defaults_with_a_notice() {
        for text in [None, Some("   \n"), Some("# only a comment\n")] {
            let dir = tempfile::tempdir().unwrap();
            match text {
                Some(text) => write_settings(dir.path(), text),
                None => crate::host_fs::create_dir_all(dir.path().join(".upriv")).unwrap(),
            }
            let opened =
                open_or_initialize_data_folder(dir.path(), Some(&initial_locale("es"))).unwrap();
            assert!(!opened.created);
            assert!(settings_text(dir.path()).contains("locale = \"es\""));
            assert!(dir.path().join(".upriv/vaults").host_is_dir());
        }
    }

    #[test]
    fn settings_that_do_not_parse_are_quarantined_and_started_over() {
        let dir = tempfile::tempdir().unwrap();
        crate::host_fs::create_dir_all(dir.path().join(".upriv/vaults/kept")).unwrap();
        write_settings(dir.path(), "[ui\nlocale = broken\n");

        open_or_initialize_data_folder(dir.path(), Some(&initial_locale("es"))).unwrap();
        assert!(settings_text(dir.path()).contains("locale = \"es\""));
        assert!(
            dir.path().join(".upriv/vaults/kept").host_is_dir(),
            "nothing else of .upriv moves"
        );
        let aside: Vec<String> = crate::host_fs::read_dir(dir.path().join(".upriv"))
            .unwrap()
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.starts_with("app_settings.toml.corrupt."))
            .collect();
        assert_eq!(aside.len(), 1, "{aside:?}");
        assert_eq!(
            crate::host_fs::read_to_string(dir.path().join(".upriv").join(&aside[0])).unwrap(),
            "[ui\nlocale = broken\n"
        );
    }

    /// The data folder opens over settings a newer Upriv wrote, and they stay
    /// as they are.
    #[test]
    fn settings_a_newer_upriv_wrote_are_left_as_they_are() {
        let dir = tempfile::tempdir().unwrap();
        write_settings(dir.path(), "format_version = 7\n");
        let opened = open_or_initialize_data_folder(dir.path(), None).unwrap();
        assert!(!opened.created);
        assert_eq!(settings_text(dir.path()), "format_version = 7\n");
    }

    #[test]
    fn an_upriv_entry_that_is_not_a_folder_is_never_touched() {
        let dir = tempfile::tempdir().unwrap();
        let entry = dir.path().join(".upriv");
        crate::host_fs::write(&entry, b"someone else's").unwrap();

        assert_eq!(
            inspect_data_folder_at(dir.path()),
            DataFolderContent::Unrecognized
        );
        assert!(matches!(
            validate_data_folder(dir.path()),
            Err(UprivError::DataFolderNotFound(_))
        ));
        assert!(matches!(
            open_or_initialize_data_folder(dir.path(), None),
            Err(UprivError::DataFolderUnrecognized(_))
        ));
        assert!(matches!(
            initialize_data_folder(dir.path()),
            Err(UprivError::DataFolderUnrecognized(_))
        ));
        assert_eq!(crate::host_fs::read(&entry).unwrap(), b"someone else's");
    }

    #[test]
    fn inspect_tells_empty_from_valid() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(inspect_data_folder_at(dir.path()), DataFolderContent::Empty);
        initialize_data_folder(dir.path()).unwrap();
        assert_eq!(inspect_data_folder_at(dir.path()), DataFolderContent::Valid);
    }

    #[test]
    fn a_new_data_folder_takes_the_initial_locale() {
        let dir = tempfile::tempdir().unwrap();
        let initial = initial_locale("pt-BR");
        let root = initialize_data_folder_with(dir.path(), Some(&initial)).unwrap();
        let raw = settings_text(root.root());
        assert!(
            raw.contains("locale = \"pt-BR\""),
            "expected initial app_settings.toml to carry pt-BR, got:\n{raw}"
        );
        assert!(!raw.contains("locale = \"en\""));
    }

    #[test]
    fn a_new_data_folder_with_no_initial_locale_is_in_english() {
        for initial in [
            None,
            Some(initial_locale("   ")),
            Some(InitialAppSettings::default()),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let root = initialize_data_folder_with(dir.path(), initial.as_ref()).unwrap();
            assert!(settings_text(root.root()).contains("locale = \"en\""));
        }
    }

    #[test]
    fn an_initial_locale_is_escaped() {
        let dir = tempfile::tempdir().unwrap();
        let initial = initial_locale("en\"; rogue = \"x");
        initialize_data_folder_with(dir.path(), Some(&initial)).unwrap();
        let loaded = crate::settings::load_app_settings_at(dir.path()).unwrap();
        assert_eq!(loaded.settings.ui.locale, "en\"; rogue = \"x");
    }

    #[cfg(unix)]
    #[test]
    fn dangling_upriv_link_is_unrecognized() {
        let dir = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink("gone", dir.path().join(".upriv")).unwrap();
        assert_eq!(
            inspect_data_folder_at(dir.path()),
            DataFolderContent::Unrecognized
        );
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_upriv_folder_still_validates() {
        let target = tempfile::tempdir().unwrap();
        initialize_data_folder(target.path()).unwrap();
        let dir = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(target.path().join(".upriv"), dir.path().join(".upriv"))
            .unwrap();
        assert_eq!(inspect_data_folder_at(dir.path()), DataFolderContent::Valid);
    }
}
