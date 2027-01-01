//! `.upriv-plain` at the top of a plaintext folder: which vault and session
//! wrote the folder. The session removes it once its wipe finishes, so a
//! marker that is still there means that session's files may be too.
//!
//! The same token is recorded in `state.json` before anything is written to
//! the folder. A folder is wiped only when both agree, so a folder the user
//! moved there, or another vault's folder, is never touched. With no record,
//! the folder is a vault's only when the marker holds its id and its identity:
//! two data folders on one drive can each have a vault of one name.

use std::io::{self, Read, Write};
use std::path::Path;

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::disk;
use crate::error::Result;
use crate::renames::{refused, Renames};
use crate::settings::tolerant::{FileKind, Version};

pub(super) const MARKER_NAME: &str = ".upriv-plain";
const MARKER_FORMAT_VERSION: u32 = 1;
const MARKER_MAX_BYTES: u64 = 16 * 1024;

/// The number a marker with none holds.
fn first_format_version() -> u32 {
    1
}

/// A marker a newer Upriv wrote, which this Upriv does not read
/// ([`is_too_new`]).
#[derive(Debug, thiserror::Error)]
#[error("marker written by a newer Upriv")]
struct MarkerTooNew(u64);

/// True when `error`, from [`read`], is a marker a newer Upriv wrote.
pub(super) fn is_too_new(error: &io::Error) -> bool {
    error
        .get_ref()
        .is_some_and(|inner| inner.is::<MarkerTooNew>())
}

/// Files the app may place at the top of a folder for other apps. A marker
/// naming anything else is not trusted for it.
pub(super) const KNOWN_HELPERS: &[&str] = &[".nomedia", ".metadata_never_index"];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Marker {
    #[serde(default = "first_format_version")]
    pub format_version: u32,
    pub vault_id: String,
    /// The vault's content identity.
    pub identity: Uuid,
    pub token: String,
    pub helper_files: Vec<String>,
    /// Upriv made the folder itself. A folder the user made is emptied, never
    /// removed, and keeps its permissions.
    pub made_folder: bool,
}

impl Marker {
    pub(super) fn open(
        vault_id: &str,
        identity: Uuid,
        token: &str,
        helper_files: &[String],
        made_folder: bool,
    ) -> Self {
        Self {
            format_version: MARKER_FORMAT_VERSION,
            vault_id: vault_id.to_string(),
            identity,
            token: token.to_string(),
            helper_files: helper_files.to_vec(),
            made_folder,
        }
    }

    /// Whether it names the vault of this id and content identity. A vault
    /// whose identity does not read is not told from another.
    pub(super) fn names(&self, vault_id: &str, identity: Option<Uuid>) -> bool {
        self.vault_id == vault_id && identity == Some(self.identity)
    }

    /// Written by the session `token`, whatever id its vault has since: a
    /// rename of the vault leaves the marker as it was.
    pub(super) fn written_by(&self, token: &str) -> bool {
        self.token == token
    }

    /// Helper names this marker may claim, in the order it lists them.
    pub(super) fn trusted_helpers(&self) -> Vec<&str> {
        self.helper_files
            .iter()
            .map(String::as_str)
            .filter(|name| KNOWN_HELPERS.contains(name))
            .collect()
    }
}

/// The marker in `folder`. `Ok(None)` when there is none; `InvalidData` when
/// the file is not a marker (too large, a link, or not this format), and one
/// [`is_too_new`] tells when a newer Upriv wrote it. Its `format_version`
/// reads first: missing is 1, any other value but 1 is no marker.
pub(super) fn read(folder: &Path) -> io::Result<Option<Marker>> {
    let result = read_quiet(folder);
    if let Err(error) = &result {
        if let Some(newer) = error
            .get_ref()
            .and_then(|inner| inner.downcast_ref::<MarkerTooNew>())
        {
            crate::settings::too_new::log_met(
                FileKind::Marker,
                Some(&folder.join(MARKER_NAME)),
                newer.0,
            );
        }
    }
    result
}

pub(super) fn read_quiet(folder: &Path) -> io::Result<Option<Marker>> {
    let path = folder.join(MARKER_NAME);
    let mut file = match disk::open_for_import(&path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    let mut bytes = Vec::new();
    (&mut file)
        .take(MARKER_MAX_BYTES + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MARKER_MAX_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "marker too large",
        ));
    }
    let value: serde_json::Value = serde_json::from_slice(&bytes)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    match Version::of_json(&value, MARKER_FORMAT_VERSION) {
        Version::Readable => {}
        Version::TooNew(format_version) => {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                MarkerTooNew(format_version),
            ));
        }
        Version::Unreadable => {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "unknown marker format",
            ))
        }
    }
    let marker = serde_json::from_value(value)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    Ok(Some(marker))
}

/// Replace the marker in `folder` in one rename.
pub(super) fn write(folder: &Path, marker: &Marker) -> Result<()> {
    let bytes = serde_json::to_vec(marker)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    let (temp, mut file) = disk::create_temp(folder)?;
    let written = (|| {
        file.write_all(&bytes)?;
        file.sync_all()?;
        drop(file);
        // On the disk before the folder counts on it: an empty marker would
        // prove nothing after a power cut.
        let mut marker = Renames::default();
        marker
            .replace(&temp, &folder.join(MARKER_NAME))
            .map_err(refused)?;
        marker.flush()
    })();
    if written.is_err() {
        disk::discard(&temp);
    }
    written?;
    super::residue::hide(&folder.join(MARKER_NAME));
    Ok(())
}

pub(super) fn remove(folder: &Path) -> io::Result<()> {
    match crate::host_fs::remove_file(folder.join(MARKER_NAME)) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        other => other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn marker_round_trips_and_is_removed() {
        let tmp = tempfile::tempdir().unwrap();
        let marker = Marker::open(
            "notes",
            Uuid::new_v4(),
            "token-1",
            &[".nomedia".to_string()],
            true,
        );
        write(tmp.path(), &marker).unwrap();
        let read_back = read(tmp.path()).unwrap().expect("marker");
        assert_eq!(read_back, marker);
        assert!(read_back.written_by("token-1"));
        assert!(!read_back.written_by("token-2"));
        let names: Vec<_> = std::fs::read_dir(tmp.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(names, vec![std::ffi::OsString::from(MARKER_NAME)]);

        remove(tmp.path()).unwrap();
        assert_eq!(read(tmp.path()).unwrap(), None);
        remove(tmp.path()).unwrap();
    }

    #[test]
    fn a_missing_marker_is_none_and_a_foreign_file_is_invalid() {
        let tmp = tempfile::tempdir().unwrap();
        assert_eq!(read(tmp.path()).unwrap(), None);
        std::fs::write(tmp.path().join(MARKER_NAME), b"{\"anything\":1}").unwrap();
        assert_eq!(
            read(tmp.path()).unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );
    }

    /// No number reads as 1, `2` is a newer Upriv's, and another value is no
    /// marker.
    #[test]
    fn a_marker_follows_its_format_version() {
        let tmp = tempfile::tempdir().unwrap();
        let body = r#""vault_id":"notes","identity":"2b0f6b0e-6f0a-4c39-9a53-4d1f5b1c7e10","token":"t","helper_files":[],"made_folder":true"#;
        let read_with = |number: &str| {
            std::fs::write(tmp.path().join(MARKER_NAME), format!("{{{number}{body}}}")).unwrap();
            read(tmp.path())
        };
        let marker = read_with("").unwrap().unwrap();
        assert_eq!(marker.format_version, 1);
        assert!(marker.written_by("t"));
        let newer = read_with(r#""format_version":2,"#).unwrap_err();
        assert!(is_too_new(&newer));
        let other = read_with(r#""format_version":"1","#).unwrap_err();
        assert_eq!(other.kind(), io::ErrorKind::InvalidData);
        assert!(!is_too_new(&other));
    }

    #[test]
    fn helpers_outside_the_known_list_are_not_trusted() {
        let marker = Marker::open(
            "notes",
            Uuid::new_v4(),
            "t",
            &[".nomedia".to_string(), "taxes.pdf".to_string()],
            true,
        );
        assert_eq!(marker.trusted_helpers(), vec![".nomedia"]);
    }

    #[cfg(unix)]
    #[test]
    fn a_marker_that_is_a_link_is_refused() {
        let tmp = tempfile::tempdir().unwrap();
        let elsewhere = tmp.path().join("elsewhere.json");
        let marker = Marker::open("notes", Uuid::new_v4(), "t", &[], true);
        std::fs::write(&elsewhere, serde_json::to_vec(&marker).unwrap()).unwrap();
        std::os::unix::fs::symlink(&elsewhere, tmp.path().join(MARKER_NAME)).unwrap();
        assert!(read(tmp.path()).is_err());
    }
}
