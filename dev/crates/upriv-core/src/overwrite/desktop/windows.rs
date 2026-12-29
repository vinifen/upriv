//! Keep the base handle through disposition, including while verifying all
//! named streams. A different object at the original path cannot be deleted.
use super::{changed, host_fs, File, Kind, OpenOptions, Path, Reason, Stamp};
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

fn open_stream(path: &Path, stamp: &Stamp, name: &str, len: u64, write: bool) -> io::Result<File> {
    let mut stream = path.as_os_str().to_owned();
    stream.push(":");
    stream.push(name);
    let file = OpenOptions::new()
        .read(true)
        .write(write)
        .share_mode(READ | SHARE_DELETE)
        .custom_flags(super::OPEN_REPARSE_POINT | BACKUP_SEMANTICS)
        .open(stream)?;
    if file.metadata()?.is_symlink()
        || host_fs::windows_file_info(&file)?.len != len
        || host_fs::opened_identity(&file)? != stamp.id
    {
        return Err(changed());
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
            let mut file = open_stream(path, stamp, &name, len, false)?;
            let hash = read_digest(&mut file, &[(0, len)], job)?;
            *bytes += len;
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
        return Err(changed());
    }
    Ok(())
}

/// Overwrite and delete one item. The owner's read-only mark, which Windows
/// refuses both for, is lifted first and put back on an item that stays.
pub(in crate::overwrite) fn erase(entry: &Entry, job: &Job) -> io::Result<()> {
    super::at_parent(&entry.path, |path| {
        let mut permissions = std::fs::symlink_metadata(path)?.permissions();
        let marked = permissions.readonly();
        if marked {
            // Windows has no owner, group, and others to open the file to.
            #[allow(clippy::permissions_set_readonly_false)]
            permissions.set_readonly(false);
            std::fs::set_permissions(path, permissions.clone())?;
        }
        let erased = erase_unmarked(entry, job);
        if marked && erased.is_err() {
            permissions.set_readonly(true);
            let _ = std::fs::set_permissions(path, permissions);
        }
        erased
    })
}

fn erase_unmarked(entry: &Entry, job: &Job) -> io::Result<()> {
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
    if host_fs::opened_identity(&base)? != entry.stamp.id {
        return Err(changed());
    }
    if entry.stamp.kind == Kind::Name {
        return dispose(&base);
    }
    if base.metadata()?.is_symlink() {
        return Err(changed());
    }
    if let Some(expected) = entry.content {
        if fingerprint(&mut base, entry.stamp.kind, job)? != expected {
            return Err(changed());
        }
    } else if std::fs::read_dir(&entry.path)?.next().is_some() {
        return Err(changed());
    }
    check_inventory(entry)?;
    let mut streams = Vec::new();
    for stream in &entry.streams {
        let mut file = open_stream(&entry.path, &entry.stamp, &stream.name, stream.len, true)?;
        if read_digest(&mut file, &[(0, stream.len)], job)? != stream.hash {
            return Err(changed());
        }
        streams.push(file);
    }
    if let Kind::File { size, .. } = entry.stamp.kind {
        if file_stamp(&base)? != entry.stamp {
            return Err(changed());
        }
        verify_overwrite(&mut base, size, job)?;
    }
    for (file, stream) in streams.iter_mut().zip(&entry.streams) {
        // A directory's named data stream can retain FILE_ATTRIBUTE_DIRECTORY.
        // Use its own length and handle, independent of the base file type.
        let whole = [(0, stream.len)];
        let expected = write_pass(file, &whole, job)?;
        if host_fs::windows_file_info(file)?.len != stream.len
            || read_digest(file, &whole, job)? != expected
        {
            return Err(Reason::Unreadable.into());
        }
    }
    check_inventory(entry)?;
    if job.is_stopped() {
        return Err(changed());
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
    let set = |class: u32, info: *const u8, size: u32| {
        let done = unsafe { SetFileInformationByHandle(file.as_raw_handle(), class, info, size) };
        if done == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    };
    const FILE_DISPOSITION_INFO: u32 = 4;
    const FILE_DISPOSITION_INFO_EX: u32 = 21;
    // DELETE | POSIX_SEMANTICS: the name goes as this handle closes, also
    // while an antivirus or an indexer still reads the file, so the folder it
    // is in can go. FAT and exFAT know only the other one, a BOOLEAN. Both
    // take only an empty folder.
    let flags = 3u32;
    set(FILE_DISPOSITION_INFO_EX, (&raw const flags).cast(), 4)
        .or_else(|_| set(FILE_DISPOSITION_INFO, &1u8, 1))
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

    fn erase_all(name: &str, paths: Vec<std::path::PathBuf>) -> crate::overwrite::Report {
        let preview = run(&format!("{name}-check"), paths.clone(), None).unwrap();
        assert!(preview.failures.is_empty());
        run(name, paths, Some(preview.confirmation)).unwrap()
    }

    #[test]
    fn a_file_marked_read_only_goes_with_its_streams() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("folder");
        std::fs::create_dir(&folder).unwrap();
        let path = folder.join("notes");
        std::fs::write(&path, b"notes").unwrap();
        std::fs::write(folder.join("notes:draft"), b"draft").unwrap();
        for marked in [&path, &folder] {
            let mut permissions = std::fs::metadata(marked).unwrap().permissions();
            permissions.set_readonly(true);
            std::fs::set_permissions(marked, permissions).unwrap();
        }
        let report = erase_all("marked", vec![folder.clone()]);
        assert_eq!((report.removed, report.failures.len()), (1, 0));
        assert!(!folder.exists());
    }

    #[test]
    fn a_junction_goes_and_its_target_stays() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("target");
        let folder = dir.path().join("folder");
        std::fs::create_dir(&target).unwrap();
        std::fs::create_dir(&folder).unwrap();
        std::fs::write(target.join("keep"), b"keep").unwrap();
        let made = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(folder.join("junction"))
            .arg(&target)
            .output()
            .unwrap();
        assert!(made.status.success());
        let report = erase_all("junction", vec![folder.clone()]);
        assert_eq!((report.names, report.failures.len()), (1, 0));
        assert!(!folder.exists());
        assert_eq!(std::fs::read(target.join("keep")).unwrap(), b"keep");
    }

    #[test]
    fn every_chosen_name_of_a_file_goes() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("folder");
        std::fs::create_dir(&folder).unwrap();
        std::fs::write(folder.join("a"), b"secret").unwrap();
        std::fs::hard_link(folder.join("a"), folder.join("b")).unwrap();
        let report = erase_all("names", vec![folder.clone()]);
        assert_eq!((report.removed, report.names, report.linked), (1, 0, 0));
        assert!(report.failures.is_empty() && !folder.exists());
    }

    #[test]
    fn a_file_another_program_holds_stays_and_the_rest_goes() {
        let dir = tempfile::tempdir().unwrap();
        let (held, free) = (dir.path().join("held"), dir.path().join("free"));
        std::fs::write(&held, b"held").unwrap();
        std::fs::write(&free, b"free").unwrap();
        let holder = OpenOptions::new()
            .read(true)
            .share_mode(READ)
            .open(&held)
            .unwrap();
        let paths = vec![held.clone(), free.clone()];
        let preview = run("held-check", paths.clone(), None).unwrap();
        let report = run("held", paths, Some(preview.confirmation)).unwrap();
        assert_eq!(report.failures.len(), 1);
        assert_eq!(report.failures[0].reason, Reason::InUse);
        assert!(!free.exists());
        drop(holder);
        assert_eq!(std::fs::read(&held).unwrap(), b"held");
    }

    /// OneDrive marks its files this way, those on the disk too.
    #[test]
    fn a_file_a_sync_program_marked_goes() {
        #[link(name = "kernel32")]
        extern "system" {
            fn DeviceIoControl(
                handle: *mut core::ffi::c_void,
                code: u32,
                input: *const u8,
                input_len: u32,
                output: *mut u8,
                output_len: u32,
                returned: *mut u32,
                overlapped: *mut core::ffi::c_void,
            ) -> i32;
        }
        const FSCTL_SET_REPARSE_POINT: u32 = 0x0009_00A4;
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("folder");
        std::fs::create_dir(&folder).unwrap();
        let path = folder.join("notes");
        std::fs::write(&path, b"notes").unwrap();
        // A tag of no Microsoft program that stands for no other name, no
        // data, then a GUID.
        let mut mark = [0u8; 24];
        mark[..4].copy_from_slice(&0x1234u32.to_le_bytes());
        mark[8..].fill(7);
        let file = OpenOptions::new().write(true).open(&path).unwrap();
        let (handle, mut returned) = (file.as_raw_handle(), 0);
        let marked = unsafe {
            DeviceIoControl(
                handle,
                FSCTL_SET_REPARSE_POINT,
                mark.as_ptr(),
                mark.len() as u32,
                std::ptr::null_mut(),
                0,
                &mut returned,
                std::ptr::null_mut(),
            )
        };
        assert_ne!(marked, 0, "{}", io::Error::last_os_error());
        drop(file);
        let report = erase_all("cloud", vec![folder.clone()]);
        assert_eq!((report.removed, report.failures.len()), (1, 0));
        assert!(!folder.exists());
    }

    #[test]
    fn a_folder_whose_name_ends_in_a_dot_is_not_the_one_without_it() {
        let dir = tempfile::tempdir().unwrap();
        let exact = host_fs::exact_path(dir.path());
        for name in ["notes", "notes."] {
            std::fs::create_dir(exact.join(name)).unwrap();
            std::fs::write(exact.join(name).join("file"), name).unwrap();
        }
        let chosen = dir.path().join("notes.").join("file");
        let report = erase_all("dot", vec![chosen]);
        assert_eq!(report.removed, 1);
        assert!(!exact.join("notes.").join("file").exists());
        assert!(exact.join("notes").join("file").exists());
        std::fs::remove_dir(exact.join("notes.")).unwrap();
    }

    #[test]
    fn a_file_chosen_twice_in_other_letters_goes_once() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("notes");
        std::fs::write(&path, b"notes").unwrap();
        let report = erase_all("letters", vec![path.clone(), dir.path().join("NOTES")]);
        assert_eq!((report.removed, report.failures.len()), (1, 0));
        assert!(!path.exists());
    }
}
