use super::unix::PrivateFolder;
use super::{changed, document_place, file_stamp, link_count, Kind, Seen, Stamp};
use crate::host_fs::{
    detached_file, directory_identity, folder_identity, overwrite_call, symlink_metadata,
};
use std::fs::File;
use std::io;
use std::os::fd::AsRawFd;
use std::path::{Path, PathBuf};

/// The system's picker already named one document.
pub(super) fn locate(path: &Path) -> io::Result<PathBuf> {
    Ok(path.to_path_buf())
}

pub(super) fn is_folder(path: &Path) -> bool {
    overwrite_call(path, "overwrite_inspect", None).is_ok_and(|value| value["children"].is_array())
}

pub(super) fn is_there(path: &Path) -> bool {
    overwrite_call(path, "overwrite_inspect", None).is_ok()
}

/// Shared storage gives its owner no read-only mark to lift.
pub(super) fn open(path: &Path, _lift: bool) -> io::Result<File> {
    detached_file(&overwrite_call(path, "overwrite_open", None)?)
}

/// What Upriv works on now, by document: separate grants can lead to the same
/// one, whichever tree reaches it.
#[derive(Default)]
pub(super) struct InUse(Vec<PathBuf>);

impl InUse {
    /// Fails when a path in use does not tell which document it is: nothing
    /// could then keep the pass away from it.
    pub(super) fn now() -> io::Result<Self> {
        let mut places = Vec::new();
        for path in super::paths_in_use() {
            match folder_identity(&path) {
                Ok(id) => places.push(document_place(&String::from_utf8_lossy(&id))),
                Err(error) => match symlink_metadata(&path) {
                    Err(gone) if gone.kind() == io::ErrorKind::NotFound => {}
                    _ => return Err(error),
                },
            }
        }
        Ok(Self(places))
    }

    pub(super) fn holds_path(&self, _at: &Path) -> bool {
        false
    }

    pub(super) fn holds(&self, seen: &Seen) -> bool {
        self.0.iter().any(|path| seen.place.starts_with(path))
    }
}

fn location(value: &serde_json::Value) -> io::Result<&Path> {
    let relative = Path::new(value["relative"].as_str().ok_or_else(changed)?);
    if relative.is_absolute()
        || relative
            .components()
            .any(|part| !matches!(part, std::path::Component::Normal(_)))
    {
        return Err(changed());
    }
    Ok(relative)
}

// SAF grants don't imply raw filesystem access. Never ask a provider to
// recursively delete a directory, even if its last listing was empty.
fn local_folder(value: &serde_json::Value) -> io::Result<PathBuf> {
    let denied = || io::Error::from(io::ErrorKind::PermissionDenied);
    let root = Path::new(value["volume"].as_str().ok_or_else(denied)?);
    if !root.starts_with("/storage") || root.file_name().is_none() {
        return Err(denied());
    }
    let folder = root.join(location(value)?);
    if std::fs::canonicalize(&folder)? != folder || !std::fs::symlink_metadata(&folder)?.is_dir() {
        return Err(changed());
    }
    Ok(folder)
}

pub(super) fn inspect(path: &Path, _chosen: bool) -> io::Result<Seen> {
    let value = overwrite_call(path, "overwrite_inspect", None)?;
    let relative = location(&value)?;
    let place = document_place(value["document"].as_str().ok_or_else(changed)?);
    let Some(names) = value["children"].as_array() else {
        let file = open(path, false)?;
        return Ok(Seen {
            stamp: file_stamp(&file)?,
            links: link_count(&file)?,
            children: Vec::new(),
            drive: false,
            place,
        });
    };
    let drive = value["drive"] == true;
    let id = local_folder(&value)
        .and_then(|folder| directory_identity(&folder))
        .unwrap_or_else(|_| relative.as_os_str().as_encoded_bytes().to_vec());
    let children = names
        .iter()
        .map(|name| Ok(path.join(name.as_str().ok_or_else(changed)?)))
        .collect::<io::Result<_>>()?;
    Ok(Seen {
        stamp: Stamp {
            id,
            kind: Kind::Folder,
        },
        links: 1,
        children,
        drive,
        place,
    })
}

pub(super) fn remove(
    path: &Path,
    expected: &Stamp,
    retained: &mut Option<String>,
) -> io::Result<()> {
    if expected.kind == Kind::Folder {
        let value = overwrite_call(path, "overwrite_inspect", None)?;
        if !value["children"].as_array().is_some_and(Vec::is_empty) {
            return Err(changed());
        }
        let folder = local_folder(&value)?;
        if directory_identity(&folder)? != expected.id {
            return Err(changed());
        }
        return PrivateFolder::beside(&folder)?.remove(expected, None, retained);
    }
    Err(changed())
}

/// Overwrite one file with `pass`, once `check` finds it as it was, then
/// delete it through its document.
pub(super) fn erase_file(
    path: &Path,
    check: impl FnOnce(&mut File) -> io::Result<()>,
    pass: impl FnOnce(&mut File) -> io::Result<Stamp>,
    retained: &mut Option<String>,
) -> io::Result<()> {
    let mut file = open(path, true)?;
    check(&mut file)?;
    let current = pass(&mut file)?;
    if file_stamp(&file)? != current {
        return Err(changed());
    }
    let result = overwrite_call(path, "overwrite_file", Some(file.as_raw_fd()))?;
    if result["removed"] != true {
        *retained = result["retained"].as_str().map(str::to_owned);
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(())
}
