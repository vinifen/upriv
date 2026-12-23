//! Where a picked folder keeps its data folder: the folder itself, or its
//! Upriv folder.
//!
//! For the folder the person picked or typed (P), and for Default's folder on
//! a computer:
//! 1. P holds `.upriv` → P.
//! 2. A folder of P named Upriv in any case holds `.upriv` → that folder.
//! 3. P is itself named Upriv in any case → P.
//! 4. P has a folder named Upriv in any case → `.upriv` goes in it.
//! 5. Otherwise → `P/Upriv`, made with `.upriv` in it.
//!
//! Several Upriv folders side by side (a disk that tells case apart) are
//! tried with `Upriv` first, then the others in code point order. Upriv only
//! ever makes `Upriv`, and only a folder of that name: a picked folder is
//! never made.
//!
//! Every new data folder gets a `README.md` beside its `.upriv`
//! ([`write_upriv_readme`]).

use std::io::{self, Read};
use std::path::{Path, PathBuf};

use crate::host_fs::HostFsQuery;

use super::UPRIV_DIR_NAME;

/// The folder Upriv makes for a data folder.
pub const UPRIV_FOLDER: &str = "Upriv";

/// The README beside a data folder's `.upriv`.
pub(crate) const UPRIV_README_NAME: &str = "README.md";

const UPRIV_README_TEXT: &str = include_str!("UPRIV-FOLDER-README.md");

/// Whether `name` is the Upriv folder's name, in any case.
pub fn is_upriv_name(name: &str) -> bool {
    name.eq_ignore_ascii_case(UPRIV_FOLDER)
}

/// Where the rule landed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Landing {
    /// The folder that holds, or will hold, `.upriv`.
    pub folder: PathBuf,
    /// The name of P's folder the rule landed in, as P's listing spells it,
    /// or `Upriv` when [`LandMode::Quick`] found `P/Upriv/.upriv` by its
    /// path, which a disk that ignores case may spell otherwise: `None` when
    /// it landed on P.
    pub inside: Option<String>,
    /// `folder` does not exist yet: choosing it makes it.
    pub new_folder: bool,
    /// How many of P's other Upriv folders hold a `.upriv` besides the folder
    /// used.
    pub others: u32,
}

impl Landing {
    fn at(folder: PathBuf) -> Self {
        Self {
            folder,
            inside: None,
            new_folder: false,
            others: 0,
        }
    }

    fn inside(picked: &Path, name: &str) -> Self {
        Self {
            folder: picked.join(name),
            inside: Some(name.to_owned()),
            new_folder: false,
            others: 0,
        }
    }
}

/// How much the rule reads.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LandMode {
    /// Default at launch: one look for `P/.upriv`, then one for
    /// `P/Upriv/.upriv`, and a listing of P only when both find nothing.
    Quick,
    /// A status check and an apply: one look for `P/.upriv`, a listing of P,
    /// then a look inside each of its Upriv folders, which also counts the
    /// other data folders.
    Full,
}

/// Why the rule found no folder.
#[derive(Debug)]
pub enum LandError {
    /// The folder to make, `P/Upriv`, is taken by an entry that is not a
    /// folder.
    Refused,
    /// P, or what is in it, could not be read. P that is gone is `NotFound`.
    Io(io::Error),
}

impl From<io::Error> for LandError {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

/// Run the rule on `picked` (P), whose name is `picked_name`: its last
/// component on a computer, the last folder its address names on a phone.
/// Reads only, through [`crate::host_fs`], so a phone's trees work too.
/// Step 1 looks for `P/.upriv` by its path in both modes, as
/// [`super::content_of`] does.
///
/// P that is gone lands on itself, as a folder to make, when it is named
/// Upriv and its parent answers; otherwise it is `NotFound`. An entry named
/// Upriv that is no folder, picked or met where Upriv makes its folder, is
/// `Refused`.
pub fn land(
    picked: &Path,
    picked_name: Option<&str>,
    mode: LandMode,
) -> Result<Landing, LandError> {
    let holds_here = holds_upriv(picked)?;
    if mode == LandMode::Quick {
        if holds_here {
            return Ok(Landing::at(picked.to_path_buf()));
        }
        if holds_upriv(&picked.join(UPRIV_FOLDER))? {
            return Ok(Landing::inside(picked, UPRIV_FOLDER));
        }
    }
    let upriv_folders = match upriv_folders_of(picked) {
        Ok(folders) => folders,
        Err(error) if is_gone(&error) => return land_missing(picked, picked_name),
        Err(error) => return Err(error.into()),
    };
    let mut holding = Vec::new();
    for name in &upriv_folders {
        if holds_upriv(&picked.join(name))? {
            holding.push(name.as_str());
        }
    }
    let held = u32::try_from(holding.len()).unwrap_or(u32::MAX);
    if holds_here {
        return Ok(Landing {
            others: held,
            ..Landing::at(picked.to_path_buf())
        });
    }
    if let Some(first) = holding.first() {
        return Ok(Landing {
            others: held - 1,
            ..Landing::inside(picked, first)
        });
    }
    if picked_name.is_some_and(is_upriv_name) {
        return Ok(Landing::at(picked.to_path_buf()));
    }
    if let Some(first) = upriv_folders.first() {
        return Ok(Landing::inside(picked, first));
    }
    let made = picked.join(UPRIV_FOLDER);
    match crate::host_fs::entry_kind(&made) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Landing {
            new_folder: true,
            ..Landing::inside(picked, UPRIV_FOLDER)
        }),
        // A folder of that name made since the listing: it is used.
        Ok(_) if made.host_is_dir() => Ok(Landing::inside(picked, UPRIV_FOLDER)),
        Ok(_) => Err(LandError::Refused),
        Err(error) => Err(error.into()),
    }
}

/// P could not be listed: it is not there as a folder.
fn land_missing(picked: &Path, picked_name: Option<&str>) -> Result<Landing, LandError> {
    if picked_name.is_some_and(is_upriv_name) {
        match crate::host_fs::entry_kind(picked) {
            // An entry of that name that is no folder: none can be made there.
            Ok(_) => return Err(LandError::Refused),
            Err(error)
                if error.kind() == io::ErrorKind::NotFound
                    && picked.parent().is_some_and(|parent| parent.host_is_dir()) =>
            {
                return Ok(Landing {
                    new_folder: true,
                    ..Landing::at(picked.to_path_buf())
                });
            }
            Err(_) => {}
        }
    }
    Err(LandError::Io(io::Error::new(
        io::ErrorKind::NotFound,
        "the picked folder is gone",
    )))
}

/// The name a computer's folder is known by: its last component.
pub fn folder_name(path: &Path) -> Option<&str> {
    path.file_name().and_then(|name| name.to_str())
}

/// Whether `dir/.upriv` is there, as any kind of entry: what that entry is
/// stays [`super::content_of`]'s question. A `dir` that is gone, or is no
/// folder, holds none.
fn holds_upriv(dir: &Path) -> io::Result<bool> {
    match crate::host_fs::entry_kind(&dir.join(UPRIV_DIR_NAME)) {
        Ok(_) => Ok(true),
        Err(error) if is_gone(&error) => Ok(false),
        Err(error) => Err(error),
    }
}

fn is_gone(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
    )
}

/// P's folders named Upriv in any case, from one listing: `Upriv` first,
/// then the others in code point order.
fn upriv_folders_of(picked: &Path) -> io::Result<Vec<String>> {
    let mut folders = Vec::new();
    for entry in crate::host_fs::read_dir(picked)? {
        let entry = entry?;
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        if is_upriv_name(&name) && is_folder(&entry)? {
            folders.push(name);
        }
    }
    folders.sort_by(|a, b| (a != UPRIV_FOLDER).cmp(&(b != UPRIV_FOLDER)).then(a.cmp(b)));
    Ok(folders)
}

/// A listed entry is a folder, or a link to one.
fn is_folder(entry: &crate::host_fs::DirEntry) -> io::Result<bool> {
    let kind = entry.file_type()?;
    if kind.host_is_dir() {
        return Ok(true);
    }
    Ok(kind.is_symlink() && entry.path().host_is_dir())
}

/// Write the README beside the `.upriv` of `dir`, a data folder Upriv just
/// made, unless an entry of that name is there. A failure is logged and
/// leaves the data folder as it is.
pub(crate) fn write_upriv_readme(dir: &Path) {
    let path = dir.join(UPRIV_README_NAME);
    let written = match crate::host_fs::entry_kind(&path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            super::write_bytes_atomic_existing_parent(&path, UPRIV_README_TEXT.as_bytes())
        }
        Ok(_) => return,
        Err(error) => Err(error.into()),
    };
    if written.is_err() {
        crate::logging::log_event(
            crate::logging::LogLevel::Warn,
            "data_folder_readme_failed",
            &[],
        );
    }
}

/// Whether the file at `path` holds the README's text as Upriv wrote it.
/// Reads at most one byte past the text's length.
pub(crate) fn is_upriv_readme(path: &Path) -> bool {
    let Ok(file) = super::open_nofollow(path, super::NofollowMode::Read) else {
        return false;
    };
    let limit = UPRIV_README_TEXT.len() as u64 + 1;
    let mut bytes = Vec::new();
    if file.take(limit).read_to_end(&mut bytes).is_err() {
        return false;
    }
    bytes == UPRIV_README_TEXT.as_bytes()
}

/// The README's bytes, for the copies Upriv writes of a data folder.
pub(crate) fn upriv_readme_bytes() -> &'static [u8] {
    UPRIV_README_TEXT.as_bytes()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make(dir: &Path) {
        std::fs::create_dir_all(dir).unwrap();
    }

    fn data_folder(dir: &Path) {
        std::fs::create_dir_all(dir.join(".upriv")).unwrap();
    }

    fn landed(picked: &Path, mode: LandMode) -> Landing {
        land(picked, folder_name(picked), mode).unwrap()
    }

    /// Whether this disk tells `upriv` from `Upriv`.
    fn tells_case_apart(dir: &Path) -> bool {
        let probe = dir.join("case-probe");
        std::fs::write(&probe, b"").unwrap();
        let apart = !dir.join("CASE-PROBE").exists();
        std::fs::remove_file(probe).unwrap();
        apart
    }

    #[test]
    fn a_picked_folder_holding_upriv_is_used_as_it_is() {
        let dir = tempfile::tempdir().unwrap();
        data_folder(dir.path());
        data_folder(&dir.path().join("Upriv"));
        for mode in [LandMode::Quick, LandMode::Full] {
            let landing = landed(dir.path(), mode);
            assert_eq!(landing.folder, dir.path());
            assert_eq!(landing.inside, None);
            assert!(!landing.new_folder);
        }
        assert_eq!(landed(dir.path(), LandMode::Full).others, 1);
    }

    #[test]
    fn an_upriv_entry_that_is_no_folder_still_lands_on_the_picked_folder() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(".upriv"), b"not ours").unwrap();
        for mode in [LandMode::Quick, LandMode::Full] {
            assert_eq!(landed(dir.path(), mode).folder, dir.path());
        }
    }

    #[test]
    fn an_upriv_folder_holding_a_data_folder_is_used() {
        let dir = tempfile::tempdir().unwrap();
        data_folder(&dir.path().join("Upriv"));
        for mode in [LandMode::Quick, LandMode::Full] {
            let landing = landed(dir.path(), mode);
            assert_eq!(landing.folder, dir.path().join("Upriv"));
            assert_eq!(landing.inside.as_deref(), Some("Upriv"));
            assert!(!landing.new_folder);
            assert_eq!(landing.others, 0);
        }
    }

    #[test]
    fn an_upriv_folder_spelled_in_any_case_holding_a_data_folder_is_used() {
        let dir = tempfile::tempdir().unwrap();
        for name in ["upriv", "UPRIV", "UprIV"] {
            let folder = dir.path().join(name);
            data_folder(&folder);
            let full = landed(dir.path(), LandMode::Full);
            assert_eq!(full.folder, folder);
            assert_eq!(full.inside.as_deref(), Some(name));
            // Quick finds it by the path `Upriv` on a disk that ignores case.
            let quick = landed(dir.path(), LandMode::Quick);
            assert!(quick.folder.join(".upriv").is_dir(), "{name}");
            std::fs::remove_dir_all(&folder).unwrap();
        }
    }

    #[test]
    fn an_inner_upriv_with_a_data_folder_wins_inside_a_picked_upriv() {
        let dir = tempfile::tempdir().unwrap();
        let picked = dir.path().join("Upriv");
        data_folder(&picked.join("Upriv"));
        for mode in [LandMode::Quick, LandMode::Full] {
            assert_eq!(landed(&picked, mode).folder, picked.join("Upriv"));
        }
    }

    #[test]
    fn a_picked_folder_named_upriv_in_any_case_is_used() {
        let dir = tempfile::tempdir().unwrap();
        for name in ["Upriv", "upriv", "UPRIV"] {
            let picked = dir.path().join(name);
            make(&picked);
            // An Upriv folder with no data folder inside does not win.
            make(&picked.join("Upriv"));
            for mode in [LandMode::Quick, LandMode::Full] {
                let landing = landed(&picked, mode);
                assert_eq!(landing.folder, picked, "{name}");
                assert!(!landing.new_folder);
            }
            std::fs::remove_dir_all(&picked).unwrap();
        }
    }

    #[test]
    fn an_upriv_folder_without_a_data_folder_takes_one() {
        let dir = tempfile::tempdir().unwrap();
        make(&dir.path().join("Upriv"));
        for mode in [LandMode::Quick, LandMode::Full] {
            let landing = landed(dir.path(), mode);
            assert_eq!(landing.folder, dir.path().join("Upriv"));
            assert!(!landing.new_folder);
        }
    }

    #[test]
    fn a_folder_with_nothing_of_upriv_gets_an_upriv_folder() {
        let dir = tempfile::tempdir().unwrap();
        make(&dir.path().join("Upriv (1)"));
        make(&dir.path().join("Upriv_2"));
        for mode in [LandMode::Quick, LandMode::Full] {
            let landing = landed(dir.path(), mode);
            assert_eq!(landing.folder, dir.path().join("Upriv"));
            assert_eq!(landing.inside.as_deref(), Some("Upriv"));
            assert!(landing.new_folder);
        }
        assert!(!dir.path().join("Upriv").exists(), "the rule only reads");
    }

    #[test]
    fn a_file_named_upriv_refuses_the_folder_to_make() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("Upriv");
        std::fs::write(&file, b"a file").unwrap();
        // Met where Upriv makes its folder, and picked itself.
        for picked in [dir.path(), file.as_path()] {
            for mode in [LandMode::Quick, LandMode::Full] {
                assert!(
                    matches!(
                        land(picked, folder_name(picked), mode),
                        Err(LandError::Refused)
                    ),
                    "{picked:?}"
                );
            }
        }
    }

    #[test]
    fn a_missing_folder_named_upriv_is_made_when_its_parent_answers() {
        let dir = tempfile::tempdir().unwrap();
        let picked = dir.path().join("upriv");
        for mode in [LandMode::Quick, LandMode::Full] {
            let landing = landed(&picked, mode);
            assert_eq!(landing.folder, picked);
            assert!(landing.new_folder);
            assert_eq!(landing.inside, None);
        }
        let orphan = dir.path().join("gone/Upriv");
        let other = dir.path().join("gone");
        for picked in [orphan, other] {
            for mode in [LandMode::Quick, LandMode::Full] {
                match land(&picked, folder_name(&picked), mode) {
                    Err(LandError::Io(error)) => {
                        assert_eq!(error.kind(), io::ErrorKind::NotFound)
                    }
                    other => panic!("{picked:?}: {other:?}"),
                }
            }
        }
    }

    #[test]
    fn upriv_folders_side_by_side_pick_one_and_count_the_others() {
        let dir = tempfile::tempdir().unwrap();
        if !tells_case_apart(dir.path()) {
            return;
        }
        // None holds a data folder: `Upriv` first.
        for name in ["upriv", "UPRIV", "Upriv"] {
            make(&dir.path().join(name));
        }
        assert_eq!(
            landed(dir.path(), LandMode::Full).folder,
            dir.path().join("Upriv")
        );
        // Several hold one: `Upriv` wins, and the others are counted.
        data_folder(&dir.path().join("upriv"));
        data_folder(&dir.path().join("Upriv"));
        let landing = landed(dir.path(), LandMode::Full);
        assert_eq!(landing.inside.as_deref(), Some("Upriv"));
        assert_eq!(landing.others, 1);
        // Without `Upriv`, the first in code point order wins.
        std::fs::remove_dir_all(dir.path().join("Upriv")).unwrap();
        data_folder(&dir.path().join("UPRIV"));
        for mode in [LandMode::Quick, LandMode::Full] {
            assert_eq!(landed(dir.path(), mode).inside.as_deref(), Some("UPRIV"));
        }
        // With none holding one, the first variant in that order takes it.
        std::fs::remove_dir_all(dir.path().join("UPRIV/.upriv")).unwrap();
        std::fs::remove_dir_all(dir.path().join("upriv/.upriv")).unwrap();
        let landing = landed(dir.path(), LandMode::Full);
        assert_eq!(landing.inside.as_deref(), Some("UPRIV"));
        assert!(!landing.new_folder);
    }

    #[cfg(unix)]
    #[test]
    fn quick_finds_the_upriv_folder_of_a_folder_that_cannot_be_listed() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let picked = dir.path().join("app");
        data_folder(&picked.join("Upriv"));
        std::fs::set_permissions(&picked, std::fs::Permissions::from_mode(0o300)).unwrap();
        let quick = land(&picked, folder_name(&picked), LandMode::Quick);
        std::fs::set_permissions(&picked, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(quick.unwrap().folder, picked.join("Upriv"));
    }

    #[test]
    fn the_readme_is_written_once_and_never_over_a_file_of_that_name() {
        let dir = tempfile::tempdir().unwrap();
        write_upriv_readme(dir.path());
        let path = dir.path().join(UPRIV_README_NAME);
        assert!(is_upriv_readme(&path));
        std::fs::write(&path, b"mine").unwrap();
        write_upriv_readme(dir.path());
        assert_eq!(std::fs::read(&path).unwrap(), b"mine");
        assert!(!is_upriv_readme(&path));
    }

    #[test]
    fn an_edited_readme_is_not_upriv_s() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(UPRIV_README_NAME);
        let mut longer = UPRIV_README_TEXT.as_bytes().to_vec();
        longer.push(b'x');
        std::fs::write(&path, &longer).unwrap();
        assert!(!is_upriv_readme(&path));
        assert!(!is_upriv_readme(&dir.path().join("missing.md")));
    }

    #[test]
    fn the_readme_names_every_folder_it_explains() {
        for name in [".upriv/", "upriv-backups/", "upriv-unlocked/"] {
            assert!(UPRIV_README_TEXT.contains(name), "{name}");
        }
    }
}
