//! Keep the base handle through disposition, including while verifying all
//! named streams. A different object at the original path cannot be deleted.
use super::{host_fs, refused, File, OpenOptions, Path, Stamp};
use crate::overwrite::{
    file_stamp, fingerprint, read_digest, verify_overwrite, write_pass, Entry, Job,
};
use std::io;
use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};

const READ: u32 = 1;
const SHARE_DELETE: u32 = 4;
const DELETE: u32 = 0x10000;
const ATTRIBUTES: u32 = 0x80;
const BACKUP_SEMANTICS: u32 = 0x0200_0000;

#[derive(serde::Serialize)]
pub(in crate::overwrite) struct Stream {
    name: String,
    len: u64,
    hash: [u8; 32],
}

fn open_stream(path: &Path, stamp: &Stamp, name: &str, len: u64) -> io::Result<File> {
    let mut stream = path.as_os_str().to_owned();
    stream.push(":");
    stream.push(name);
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .share_mode(READ | SHARE_DELETE)
        .custom_flags(super::OPEN_REPARSE_POINT | BACKUP_SEMANTICS)
        .open(stream)?;
    let info = host_fs::windows_file_info(&file)?;
    if info.attributes & host_fs::WINDOWS_FILE_ATTRIBUTE_REPARSE_POINT != 0
        || info.links != 1
        || info.len != len
        || host_fs::opened_identity(&file)? != stamp.id
    {
        return Err(refused());
    }
    Ok(file)
}

pub(in crate::overwrite) fn measure(
    path: &Path,
    stamp: &Stamp,
    job: &Job,
    bytes: &mut u64,
) -> io::Result<Vec<Stream>> {
    host_fs::named_streams(path)?
        .into_iter()
        .map(|(name, len)| {
            let mut file = open_stream(path, stamp, &name, len)?;
            let hash = read_digest(&mut file, len, job)?;
            *bytes = bytes.checked_add(len).ok_or_else(refused)?;
            Ok(Stream { name, len, hash })
        })
        .collect()
}

fn check_inventory(entry: &Entry) -> io::Result<()> {
    let actual = host_fs::named_streams(&entry.path)?;
    if actual
        .iter()
        .map(|(name, len)| (name, *len))
        .ne(entry.streams.iter().map(|s| (&s.name, s.len)))
    {
        return Err(refused());
    }
    Ok(())
}

pub(in crate::overwrite) fn erase(entry: &Entry, job: &Job) -> io::Result<()> {
    super::check(&entry.path)?;
    let mut options = OpenOptions::new();
    let rights = if entry.content.is_some() {
        0xc000_0000
    } else {
        ATTRIBUTES
    };
    let mut base = options
        .access_mode(rights | DELETE)
        .share_mode(READ)
        .custom_flags(super::OPEN_REPARSE_POINT | BACKUP_SEMANTICS)
        .open(&entry.path)?;
    let info = host_fs::windows_file_info(&base)?;
    if host_fs::opened_identity(&base)? != entry.stamp.id
        || info.attributes & host_fs::WINDOWS_FILE_ATTRIBUTE_REPARSE_POINT != 0
    {
        return Err(refused());
    }
    if let Some(expected) = entry.content {
        if fingerprint(&mut base, &entry.stamp, job)? != expected {
            return Err(refused());
        }
    } else if std::fs::read_dir(&entry.path)?.next().is_some() {
        return Err(refused());
    }
    check_inventory(entry)?;
    let mut streams = Vec::new();
    for stream in &entry.streams {
        let mut file = open_stream(&entry.path, &entry.stamp, &stream.name, stream.len)?;
        if read_digest(&mut file, stream.len, job)? != stream.hash {
            return Err(refused());
        }
        streams.push(file);
    }
    if let Some(len) = entry.stamp.size {
        if file_stamp(&base)? != entry.stamp {
            return Err(refused());
        }
        verify_overwrite(&mut base, len, job)?;
    }
    for (file, stream) in streams.iter_mut().zip(&entry.streams) {
        // A directory's named data stream can retain FILE_ATTRIBUTE_DIRECTORY.
        // Use its own length and handle, independent of the base file type.
        let expected = write_pass(file, stream.len, job)?;
        if host_fs::windows_file_info(file)?.len != stream.len
            || read_digest(file, stream.len, job)? != expected
        {
            return Err(refused());
        }
    }
    check_inventory(entry)?;
    if job.is_stopped() || host_fs::windows_file_info(&base)?.links != 1 {
        return Err(refused());
    }
    dispose(&base)
}

fn dispose(file: &File) -> io::Result<()> {
    #[link(name = "kernel32")]
    extern "system" {
        fn SetFileInformationByHandle(
            handle: *mut core::ffi::c_void,
            class: u32,
            info: *const u8,
            size: u32,
        ) -> i32;
    }
    const FILE_DISPOSITION_INFO: u32 = 4;
    // FILE_DISPOSITION_INFO contains one BOOLEAN. Windows also requires
    // the directory to be empty when setting its delete disposition.
    let delete = 1u8;
    if unsafe {
        SetFileInformationByHandle(file.as_raw_handle(), FILE_DISPOSITION_INFO, &delete, 1)
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::overwrite::run;
    #[test]
    fn named_streams_count_and_change_the_confirmation() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("notes");
        let stream = dir.path().join("notes:draft");
        std::fs::write(&path, b"notes").unwrap();
        std::fs::write(&stream, b"draft").unwrap();
        let preview = run("streams-preview", vec![path.clone()], None).unwrap();
        assert_eq!(preview.bytes, 10);
        std::fs::write(&stream, b"other").unwrap();
        assert!(run(
            "streams-refuse",
            vec![path.clone()],
            Some(preview.confirmation)
        )
        .is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"notes");
        let preview = run("streams-again", vec![path.clone()], None).unwrap();
        let mut held = File::open(&stream).unwrap();
        let report = run(
            "streams-write",
            vec![path.clone()],
            Some(preview.confirmation),
        )
        .unwrap();
        assert!(report.failures.is_empty());
        let mut data = Vec::new();
        std::io::Read::read_to_end(&mut held, &mut data).unwrap();
        assert_ne!(data, b"other");
        drop(held);
        assert!(!path.exists());
    }
}
