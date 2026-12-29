use super::{check_original, file_stamp, refused, Stamp};
use crate::host_fs::{detached_file, directory_identity, overwrite_call};
use std::fs::File;
use std::io;
use std::os::fd::AsRawFd;
use std::path::{Path, PathBuf};

pub(super) fn open(path: &Path) -> io::Result<File> {
    detached_file(&overwrite_call(path, "overwrite_open", None)?)
}

pub(super) fn ensure_inactive(path: &Path, active: &Path) -> io::Result<()> {
    // Separate SAF grants can lead to the same document. Compare the encoded
    // document IDs, independent of the tree used to reach each one.
    let value = overwrite_call(path, "overwrite_inspect", None)?;
    let selected = value["document"].as_str().ok_or_else(refused)?;
    let current = crate::host_fs::folder_identity(&active.join(crate::paths::UPRIV_DIR_NAME))?;
    if selected.as_bytes().eq_ignore_ascii_case(&current) {
        return Err(refused());
    }
    Ok(())
}

fn location<'a>(path: &Path, value: &'a serde_json::Value) -> io::Result<&'a Path> {
    let relative = Path::new(value["relative"].as_str().ok_or_else(refused)?);
    if relative.is_absolute()
        || relative
            .components()
            .any(|part| !matches!(part, std::path::Component::Normal(_)))
    {
        return Err(refused());
    }
    check_original(relative, super::selected_upriv_depth(path))?;
    Ok(relative)
}

// SAF grants don't imply raw filesystem access. Never ask a provider to
// recursively delete a directory, even if its last listing was empty.
fn local_folder(path: &Path, value: &serde_json::Value) -> io::Result<PathBuf> {
    let root = Path::new(value["volume"].as_str().ok_or_else(refused)?);
    if !root.starts_with("/storage") || root.file_name().is_none() {
        return Err(refused());
    }
    let folder = root.join(location(path, value)?);
    if std::fs::canonicalize(&folder)? != folder || !std::fs::symlink_metadata(&folder)?.is_dir() {
        return Err(refused());
    }
    Ok(folder)
}

pub(super) fn inspect(path: &Path) -> io::Result<(Stamp, Vec<PathBuf>)> {
    let value = overwrite_call(path, "overwrite_inspect", None)?;
    let relative = location(path, &value)?;
    let Some(names) = value["children"].as_array() else {
        return Ok((file_stamp(&open(path)?)?, Vec::new()));
    };
    let id = local_folder(path, &value)
        .and_then(|folder| directory_identity(&folder))
        .unwrap_or_else(|_| relative.as_os_str().as_encoded_bytes().to_vec());
    let children = names
        .iter()
        .map(|name| Ok(path.join(name.as_str().ok_or_else(refused)?)))
        .collect::<io::Result<_>>()?;
    Ok((
        Stamp {
            id,
            modified: None,
            size: None,
        },
        children,
    ))
}

pub(super) fn remove(
    path: &Path,
    expected: &Stamp,
    retained: &mut Option<String>,
) -> io::Result<()> {
    if expected.size.is_none() {
        let value = overwrite_call(path, "overwrite_inspect", None)?;
        if !value["children"].as_array().is_some_and(Vec::is_empty) {
            return Err(refused());
        }
        let folder = local_folder(path, &value)?;
        if directory_identity(&folder)? != expected.id {
            return Err(refused());
        }
        return super::unix::claim_and_remove(&folder, expected, retained);
    }
    let file = open(path)?;
    if file_stamp(&file)? != *expected {
        return Err(refused());
    }
    let result = overwrite_call(path, "overwrite_file", Some(file.as_raw_fd()))?;
    if result["removed"] != true {
        *retained = result["retained"].as_str().map(str::to_owned);
        return Err(refused());
    }
    Ok(())
}
