//! The folders a listing gives, by the names Upriv knows them by.

use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};

use unicode_normalization::{is_nfc, UnicodeNormalization};

use crate::host_fs::{folder_identity, HostFsQuery};

/// The folders in `dir` ([`folders_through`]), none when `dir` is a link or
/// any other thing that is no folder.
pub(crate) fn folders_in(dir: &Path) -> io::Result<Vec<PathBuf>> {
    match crate::host_fs::symlink_metadata(dir) {
        Ok(meta) if meta.host_is_dir() => folders_through(dir),
        Ok(_) => Ok(Vec::new()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(error),
    }
}

/// The folders in `dir`, which may be a link to one, sorted by path, links
/// among them left out: none when `dir` is not there. Each has its composed
/// name wherever that name leads to it ([`by_composed_name`]).
pub(crate) fn folders_through(dir: &Path) -> io::Result<Vec<PathBuf>> {
    if !dir.host_is_dir() {
        return Ok(Vec::new());
    }
    let mut folders = Vec::new();
    for entry in crate::host_fs::read_dir(dir)? {
        let entry = entry?;
        if entry.file_type()?.host_is_dir() {
            folders.push(by_composed_name(entry.path()));
        }
    }
    folders.sort();
    Ok(folders)
}

/// `path`, with its last name composed (NFC) when that name leads to the same
/// folder. A Mac gives some names decomposed (`한` as its parts), and opens
/// them by either form; Linux opens them by the bytes on the disk alone.
pub(crate) fn by_composed_name(path: PathBuf) -> PathBuf {
    let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
        return path;
    };
    if is_nfc(name) {
        return path;
    }
    let composed = path.with_file_name(name.nfc().collect::<String>());
    let same = match (folder_identity(&composed), folder_identity(&path)) {
        (Ok(composed), Ok(listed)) => composed == listed,
        _ => false,
    };
    if same {
        composed
    } else {
        path
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn it_gives_the_folders_and_nothing_else() {
        let tmp = tempfile::tempdir().unwrap();
        assert!(folders_in(&tmp.path().join("gone")).unwrap().is_empty());
        std::fs::create_dir(tmp.path().join("b")).unwrap();
        std::fs::create_dir(tmp.path().join("a")).unwrap();
        std::fs::write(tmp.path().join("file"), b"x").unwrap();
        std::fs::create_dir(tmp.path().join("a/inside")).unwrap();
        #[cfg(unix)]
        {
            let link = tmp.path().join("link");
            std::os::unix::fs::symlink(tmp.path().join("a"), &link).unwrap();
            assert!(folders_in(&link).unwrap().is_empty());
            assert_eq!(folders_through(&link).unwrap(), [link.join("inside")]);
        }
        assert_eq!(
            folders_in(tmp.path()).unwrap(),
            [tmp.path().join("a"), tmp.path().join("b")]
        );
        assert!(folders_in(&tmp.path().join("file")).unwrap().is_empty());
    }

    /// The folder is made decomposed; whether its composed name leads to it
    /// is the file system's answer, and the path given always opens it.
    #[test]
    fn a_decomposed_name_is_composed_only_where_that_leads_to_the_folder() {
        let tmp = tempfile::tempdir().unwrap();
        let decomposed = tmp.path().join("한국".nfd().collect::<String>());
        let composed = tmp.path().join("한국");
        std::fs::create_dir(&decomposed).unwrap();
        let expected = if composed.is_dir() {
            &composed
        } else {
            &decomposed
        };
        assert_eq!(
            folders_in(tmp.path()).unwrap(),
            std::slice::from_ref(expected)
        );
        if !composed.is_dir() {
            // Two folders: each keeps its own path.
            std::fs::create_dir(&composed).unwrap();
            assert_eq!(by_composed_name(decomposed.clone()), decomposed);
        }
    }
}
