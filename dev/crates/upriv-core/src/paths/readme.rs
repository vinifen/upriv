//! The READMEs Upriv writes in its folders, in English: the data folder's,
//! beside its `.upriv`, and the one in each `rotating/`, which says that
//! Upriv deletes the backups there.
//!
//! One is written with the folder Upriv makes, where no entry has its name,
//! and never again once it is gone. It is removed only while it holds Upriv's
//! text, so a README the person wrote or edited stays, and so does the folder
//! that holds it.

use std::io::{self, Read};
use std::path::Path;

use super::NofollowMode;

pub(crate) const README_NAME: &str = "README.md";

/// A README of one kind of folder.
pub(crate) struct Readme {
    text: &'static str,
    /// Names the folder in the log.
    folder: &'static str,
}

/// Beside the `.upriv` of a data folder Upriv made, and in every copy of one.
pub(crate) static DATA_FOLDER_README: Readme = Readme {
    text: include_str!("UPRIV-FOLDER-README.md"),
    folder: "data_folder",
};

/// In the `rotating/` of a vault's backup folder.
pub(crate) static ROTATING_README: Readme = Readme {
    text: include_str!("ROTATING-FOLDER-README.md"),
    folder: "rotating",
};

impl Readme {
    pub(crate) fn bytes(&self) -> &'static [u8] {
        self.text.as_bytes()
    }

    /// Write it in `dir`, a folder that is there, unless an entry of its name
    /// is. A failure is logged and costs nothing else.
    pub(crate) fn write_in(&self, dir: &Path) {
        let path = dir.join(README_NAME);
        let written = match crate::host_fs::entry_kind(&path) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                super::write_bytes_atomic_existing_parent(&path, self.bytes())
            }
            Ok(_) => return,
            Err(error) => Err(error.into()),
        };
        if written.is_err() {
            crate::logging::log_event(
                crate::logging::LogLevel::Warn,
                "readme_failed",
                &[("folder", self.folder)],
            );
        }
    }

    /// Whether `dir` holds it as Upriv wrote it. Reads at most one byte past
    /// the text's length.
    pub(crate) fn is_in(&self, dir: &Path) -> bool {
        let Ok(file) = super::open_nofollow(&dir.join(README_NAME), NofollowMode::Read) else {
            return false;
        };
        let mut found = Vec::new();
        let limit = self.text.len() as u64 + 1;
        file.take(limit).read_to_end(&mut found).is_ok() && found == self.bytes()
    }

    /// Remove it from `dir` while it holds Upriv's text. Any other entry of
    /// its name stays, which is no error.
    pub(crate) fn remove_from(&self, dir: &Path) -> io::Result<()> {
        if self.is_in(dir) {
            crate::host_fs::remove_file(dir.join(README_NAME))
        } else {
            Ok(())
        }
    }

    /// Remove `dir` when it holds nothing, or nothing but this README as
    /// Upriv wrote it. When something came in meanwhile and the folder stays,
    /// its README goes back.
    pub(crate) fn remove_folder(&self, dir: &Path) {
        let only_readme = crate::host_fs::read_dir(dir).is_ok_and(|mut entries| {
            entries.all(|entry| entry.is_ok_and(|entry| entry.file_name() == README_NAME))
        });
        if !only_readme || self.remove_from(dir).is_err() {
            return;
        }
        let removed = crate::host_fs::remove_dir(dir);
        if removed.is_err_and(|error| error.kind() != io::ErrorKind::NotFound) {
            self.write_in(dir);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ALL: [&Readme; 2] = [&DATA_FOLDER_README, &ROTATING_README];

    #[test]
    fn a_readme_is_written_once_and_never_over_an_entry_of_its_name() {
        for readme in ALL {
            let dir = tempfile::tempdir().unwrap();
            readme.write_in(dir.path());
            assert!(readme.is_in(dir.path()));
            let path = dir.path().join(README_NAME);
            std::fs::write(&path, b"mine").unwrap();
            readme.write_in(dir.path());
            assert_eq!(std::fs::read(&path).unwrap(), b"mine");
        }
    }

    #[test]
    fn an_edited_readme_is_not_upriv_s_and_stays() {
        for readme in ALL {
            let dir = tempfile::tempdir().unwrap();
            assert!(!readme.is_in(dir.path()));
            readme.remove_from(dir.path()).unwrap();
            let longer = [readme.bytes(), b"x"].concat();
            std::fs::write(dir.path().join(README_NAME), &longer).unwrap();
            assert!(!readme.is_in(dir.path()));
            readme.remove_from(dir.path()).unwrap();
            readme.remove_folder(dir.path());
            assert_eq!(std::fs::read(dir.path().join(README_NAME)).unwrap(), longer);
        }
    }

    #[test]
    fn a_folder_goes_with_its_readme_only_when_it_holds_nothing_else() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("rotating");
        for with_readme in [false, true] {
            std::fs::create_dir(&dir).unwrap();
            if with_readme {
                ROTATING_README.write_in(&dir);
            }
            ROTATING_README.remove_folder(&dir);
            assert!(!dir.exists());
        }
        std::fs::create_dir(&dir).unwrap();
        ROTATING_README.write_in(&dir);
        std::fs::write(dir.join("a.zip"), b"zip").unwrap();
        ROTATING_README.remove_folder(&dir);
        assert!(ROTATING_README.is_in(&dir));
        ROTATING_README.remove_folder(&tmp.path().join("missing"));
        assert!(!tmp.path().join("missing").exists());
    }

    #[test]
    fn each_readme_names_the_folders_it_explains() {
        for (readme, names) in [
            (
                &DATA_FOLDER_README,
                &[
                    ".upriv/",
                    "upriv-backups/",
                    "upriv-unlocked/",
                    "rotating/",
                    "saves/",
                ][..],
            ),
            (&ROTATING_README, &["saves/"][..]),
        ] {
            for name in names {
                assert!(readme.text.contains(name), "{}: {name}", readme.folder);
            }
        }
    }
}
