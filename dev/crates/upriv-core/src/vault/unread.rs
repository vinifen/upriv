//! What a disk cannot read, met while the ciphertext of a vault is copied: out
//! (a backup, a store `.zip`, a data folder's zip), or into a new vault (from
//! a `.zip`, a folder, or a backup).
//!
//! A bad sector costs the file it is in and stops no copy. [`GapReader`] puts
//! zeros where the disk gives nothing, so a copied blob keeps its length and
//! only the chunks it lost fail their tag. After a copy out,
//! [`note_unread_blobs`] records those blobs, for the pass after the next open
//! to read through and mark their files, and says so once: no password is at
//! hand here to name the files. A copy in counts them with every other part
//! that arrives damaged (`super::import`).

use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use super::os_import::source_gone;
use super::persistence::update_vault_persistence;
use crate::error::ImportBlockReason;
use crate::failure::io_is_disk_read;
use crate::host_fs::File;
use crate::logging::{log_event, LogLevel};
use crate::settings::file_notices::{note_blobs_unread, NoticeVault};

/// How much of a file one failed read gives up.
const BLOCK: u64 = 4096;

/// A file to copy, with zeros for each [`BLOCK`] the disk cannot read. Any
/// other failure ends the read.
pub(super) struct GapReader {
    file: File,
    at: u64,
    len: u64,
    gaps: bool,
    /// What the person chose to import, when the file is of it.
    chosen: Option<PathBuf>,
}

impl GapReader {
    /// `file`, open at its start, `len` bytes long.
    pub(super) fn new(file: File, len: u64) -> Self {
        Self {
            file,
            at: 0,
            len,
            gaps: false,
            chosen: None,
        }
    }

    /// [`Self::new`] of a file of `chosen`, a file or folder. A drive that
    /// went away fails every read as a bad sector does, so once `chosen` no
    /// longer answers the read ends too.
    pub(super) fn of_chosen(file: File, len: u64, chosen: &Path) -> Self {
        Self {
            chosen: Some(chosen.to_path_buf()),
            ..Self::new(file, len)
        }
    }

    /// Whether zeros stand for a part of what was read.
    pub(super) fn has_gaps(&self) -> bool {
        self.gaps
    }

    /// Whether `error`, from a read here, is of this block alone.
    fn is_gap(&self, error: &std::io::Error) -> bool {
        let is_gone = |chosen: &PathBuf| source_gone(chosen, ImportBlockReason::Unreadable);
        self.at < self.len && io_is_disk_read(error) && !self.chosen.as_ref().is_some_and(is_gone)
    }
}

impl Read for GapReader {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let read = match self.file.read(buf) {
            Err(error) if self.is_gap(&error) => {
                let block_end = ((self.at / BLOCK + 1) * BLOCK).min(self.len);
                let lost = buf.len().min((block_end - self.at) as usize);
                self.file.seek(SeekFrom::Start(self.at + lost as u64))?;
                buf[..lost].fill(0);
                self.gaps = true;
                lost
            }
            read => read?,
        };
        self.at += read as u64;
        Ok(read)
    }
}

impl Seek for GapReader {
    fn seek(&mut self, to: SeekFrom) -> std::io::Result<u64> {
        self.at = self.file.seek(to)?;
        Ok(self.at)
    }
}

/// Record that a copy of the vault at `vault_dir` holds zeros in the blobs
/// `file_ids`, and say so.
pub(super) fn note_unread_blobs(vault_dir: &Path, vault_id: &str, file_ids: Vec<String>) {
    if file_ids.is_empty() {
        return;
    }
    let count = file_ids.len().to_string();
    log_event(
        LogLevel::Warn,
        "vault_blobs_unread",
        &[("id", vault_id), ("count", count.as_str())],
    );
    let noted = update_vault_persistence(vault_dir, vault_id, |record| {
        record.note_changed_blobs(file_ids);
    });
    if noted.is_err() {
        log_event(
            LogLevel::Warn,
            "vault_changed_blobs_unrecorded",
            &[("id", vault_id)],
        );
    }
    let settings = crate::settings::load_vault_settings(vault_dir).ok();
    note_blobs_unread(NoticeVault {
        id: vault_id,
        name: settings.as_ref().map(|c| c.vault.display_name.as_str()),
    });
}

#[cfg(all(test, unix))]
mod tests {
    use std::path::PathBuf;

    use super::*;
    use crate::host_fs::test_bad_sectors::bad_sector;
    use crate::paths::DataFolder;
    use crate::settings::file_notices::{waiting_for, FileNoticeKind};
    use crate::store::{open_store, FileProblem, CHUNK_SIZE};
    use crate::test_support::{data_folder_with, quiet_settings, test_job_id, FAST_KDF};
    use crate::vault::{
        close_vault, create_vault, export_plain_zip, export_store_zip, fs_problems, fs_read_file,
        fs_read_range, fs_write_file, import_store, load_vault_persistence, open_vault,
        save_backup_now, update_blobs, Checks, ExportInclude, StoreExportInclude,
    };

    const PASSWORD: &[u8] = b"pass-word-ok";

    /// Two chunks and a little of a third.
    fn wide() -> Vec<u8> {
        (0..2 * CHUNK_SIZE as usize + 100)
            .map(|n| n as u8)
            .collect()
    }

    /// The closed vault `id` with `/a.txt` and the wide `/b.bin`, the blob of
    /// `b.bin`, and where its second chunk starts there.
    fn vault_with_a_wide_file(id: &str) -> (tempfile::TempDir, DataFolder, PathBuf, u64) {
        let (tmp, root) = data_folder_with(&[]);
        create_vault(&root, quiet_settings(id, "Notes"), PASSWORD, FAST_KDF).unwrap();
        open_vault(&root, id, PASSWORD).unwrap();
        fs_write_file(&root, id, "/a.txt", b"first").unwrap();
        fs_write_file(&root, id, "/b.bin", &wide()).unwrap();
        close_vault(&root, id).unwrap();
        let store = root.vault_store_dir(id).unwrap();
        let opened = open_store(&store, PASSWORD).unwrap();
        let node = opened.index.find("b.bin").unwrap();
        let (file_id, _, _) = node.as_file().unwrap();
        let second = node.chunk_offsets().unwrap()[1];
        let blob = crate::store::blob_path(&store, file_id).unwrap();
        (tmp, root, blob, second)
    }

    #[test]
    fn a_bad_sector_costs_the_block_it_is_in() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("blob");
        let body: Vec<u8> = (0..3 * BLOCK as usize + 10)
            .map(|n| (n % 251 + 1) as u8)
            .collect();
        std::fs::write(&path, &body).unwrap();
        let read = |sizes: usize| {
            let file = File::open(&path).unwrap();
            let mut blob = GapReader::new(file, body.len() as u64);
            let mut out = Vec::new();
            let mut buf = vec![0xffu8; sizes];
            loop {
                match blob.read(&mut buf).unwrap() {
                    0 => return (out, blob.has_gaps()),
                    read => out.extend_from_slice(&buf[..read]),
                }
            }
        };
        assert_eq!(read(1000), (body.clone(), false));
        let _bad = bad_sector(&path, BLOCK + 7);
        // The end of the file is a block shorter than the others.
        let _last = bad_sector(&path, 3 * BLOCK);
        let mut expected = body.clone();
        expected[BLOCK as usize..2 * BLOCK as usize].fill(0);
        expected[3 * BLOCK as usize..].fill(0);
        for sizes in [1000, BLOCK as usize, 1 << 20] {
            assert_eq!(read(sizes), (expected.clone(), true), "{sizes}");
        }
    }

    /// Every read fails once the drive is away, and its path goes with it.
    #[test]
    fn a_chosen_file_that_is_gone_has_no_gaps() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("chosen.zip");
        std::fs::write(&path, [1; 10]).unwrap();
        let _bad = bad_sector(&path, 0);
        let mut chosen = GapReader::of_chosen(File::open(&path).unwrap(), 10, &path);
        let mut buf = [1; 4];
        assert_eq!(chosen.read(&mut buf).unwrap(), 4);
        assert_eq!((buf, chosen.has_gaps()), ([0; 4], true));
        std::fs::remove_file(&path).unwrap();
        assert!(io_is_disk_read(&chosen.read(&mut buf).unwrap_err()));
    }

    #[test]
    fn a_backup_and_an_export_go_on_past_a_bad_sector_and_the_file_is_marked() {
        let (_tmp, root, blob, second) = vault_with_a_wide_file("unread-copies");
        let id = "unread-copies";
        let vault_dir = root.vault_dir(id).unwrap();
        let bad = bad_sector(&blob, second + 2 * BLOCK);
        let changed = || {
            load_vault_persistence(&vault_dir)
                .unwrap()
                .unwrap()
                .changed_blobs
        };

        save_backup_now(&root, id, &test_job_id()).unwrap();
        let blob_id = crate::store::blob_file_id(&blob).unwrap();
        assert_eq!(changed(), [blob_id]);
        let out = tempfile::tempdir().unwrap();
        let export = export_store_zip(
            &root,
            id,
            StoreExportInclude::default(),
            out.path(),
            &test_job_id(),
        )
        .unwrap();
        assert_eq!(changed(), [blob_id]);
        let said: Vec<_> = waiting_for(id).into_iter().map(|said| said.kind).collect();
        assert_eq!(said, [FileNoticeKind::DiskError], "said once");

        // The vault made from the export has every other part of the file.
        let bytes = crate::host_fs::read(&export.path).unwrap();
        let mut zip = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
        let name = zip
            .file_names()
            .find(|name| name.ends_with(&format!("{blob_id}.blob")))
            .unwrap()
            .to_string();
        let mut copied = Vec::new();
        zip.by_name(&name)
            .unwrap()
            .read_to_end(&mut copied)
            .unwrap();
        let mut expected = std::fs::read(&blob).unwrap();
        let from = ((second + 2 * BLOCK) / BLOCK * BLOCK) as usize;
        expected[from..from + BLOCK as usize].fill(0);
        assert!(copied == expected, "zeros only where the disk failed");

        // The pass after the next open names the file.
        open_vault(&root, id, PASSWORD).unwrap();
        let ended = update_blobs(&root, id, &test_job_id()).unwrap();
        assert_eq!(ended.checks, Checks::Done);
        let mark = || {
            crate::session::with_open_session(&vault_dir, |session| {
                Ok(session.index.find("b.bin").unwrap().problem)
            })
            .unwrap()
        };
        assert_eq!(mark(), Some(FileProblem::DiskError));
        assert!(changed().is_empty());
        // The disk may read it again, and then the file is whole.
        drop(bad);
        assert_eq!(fs_read_file(&root, id, "/b.bin").unwrap(), wide());
        assert_eq!(mark(), None);
        close_vault(&root, id).unwrap();
    }

    /// A PDF, audio, or video is read by range only, which clears no mark.
    #[test]
    fn the_pass_after_an_open_clears_the_mark_of_a_file_the_disk_reads_again() {
        let id = "unread-again";
        let (_tmp, root, blob, second) = vault_with_a_wide_file(id);
        let vault_dir = root.vault_dir(id).unwrap();
        let mark = || {
            crate::session::with_open_session(&vault_dir, |session| {
                Ok(session.index.find("b.bin").unwrap().problem)
            })
            .unwrap()
        };
        let reopen = || {
            close_vault(&root, id).unwrap();
            open_vault(&root, id, PASSWORD).unwrap();
            let ended = update_blobs(&root, id, &test_job_id()).unwrap();
            assert_eq!(ended.checks, Checks::Done);
        };
        let bad = bad_sector(&blob, second + 2 * BLOCK);
        open_vault(&root, id, PASSWORD).unwrap();
        assert!(fs_read_range(&root, id, "/b.bin", CHUNK_SIZE as u64, 100).is_err());
        assert_eq!(mark(), Some(FileProblem::DiskError));
        reopen();
        assert_eq!(mark(), Some(FileProblem::DiskError), "still unread");
        drop(bad);
        assert!(fs_read_range(&root, id, "/b.bin", CHUNK_SIZE as u64, 100).is_ok());
        assert_eq!(mark(), Some(FileProblem::DiskError), "a range clears none");
        reopen();
        assert_eq!(mark(), None);
        close_vault(&root, id).unwrap();
    }

    #[test]
    fn a_readable_export_keeps_what_the_disk_reads_and_names_the_file() {
        let (_tmp, root, blob, second) = vault_with_a_wide_file("notes");
        let _bad = bad_sector(&blob, second + 2 * BLOCK);
        let out = tempfile::tempdir().unwrap();
        let export = export_plain_zip(
            &root,
            "notes",
            PASSWORD,
            ExportInclude {
                settings: false,
                workspace: false,
            },
            out.path(),
            &test_job_id(),
        )
        .unwrap();
        assert_eq!(export.unreadable, ["b.bin"]);
        let file = std::fs::File::open(&export.path).unwrap();
        let mut zip = zip::ZipArchive::new(file).unwrap();
        let mut body = Vec::new();
        zip.by_name("Notes-plain-text/notes/b.bin")
            .unwrap()
            .read_to_end(&mut body)
            .unwrap();
        let chunk = CHUNK_SIZE as usize;
        let mut expected = wide();
        expected[chunk..2 * chunk].fill(0);
        assert!(body == expected, "only the chunk on the sector is zeros");
    }

    /// A backup, an exported `.zip`, and the vault's own folder, each on a bad
    /// sector, all bring in the vault.
    #[test]
    fn a_vault_copied_from_a_bad_sector_loses_only_the_chunk_on_it() {
        let (_tmp, root, blob, second) = vault_with_a_wide_file("notes");
        let blob_id = crate::store::blob_file_id(&blob).unwrap();
        let saved = save_backup_now(&root, "notes", &test_job_id()).unwrap();
        let backup = saved.entry.path;
        let out = tempfile::tempdir().unwrap();
        let include = StoreExportInclude::default();
        let export = export_store_zip(&root, "notes", include, out.path(), &test_job_id()).unwrap();
        let vault_dir = root.vault_dir("notes").unwrap();
        let in_zip = |path: &Path| {
            let file = std::fs::File::open(path).unwrap();
            let mut zip = zip::ZipArchive::new(file).unwrap();
            let blob = format!("{blob_id}.blob");
            let name = zip.file_names().find(|name| name.ends_with(&blob));
            let name = name.unwrap().to_string();
            let start = zip.by_name(&name).unwrap().data_start();
            start
        };
        let path = |path: &Path| path.to_str().unwrap().to_string();
        let sources = [
            (
                format!("backup:notes/{}", saved.entry.key),
                backup.clone(),
                in_zip(&backup),
            ),
            (
                path(&export.path),
                export.path.clone(),
                in_zip(&export.path),
            ),
            (path(&vault_dir), blob.clone(), 0),
        ];
        // The folder's header file does not read either; its copy does.
        let header = vault_dir.join("store/header/vault.header");
        let _header = bad_sector(&header, 0);
        for (n, (source, file, start)) in sources.into_iter().enumerate() {
            let _bad = bad_sector(&file, start + second + 2 * BLOCK);
            let id = format!("copy-{n}");
            let settings = quiet_settings(&id, &id);
            let copied = import_store(&root, settings, &source, None, true, &test_job_id());
            assert_eq!(copied.unwrap().parts_damaged, 1, "{source}");

            open_vault(&root, &id, PASSWORD).unwrap();
            assert_eq!(fs_read_file(&root, &id, "/a.txt").unwrap(), b"first");
            let ended = update_blobs(&root, &id, &test_job_id()).unwrap();
            assert_eq!(ended.checks, Checks::Done);
            let problems = fs_problems(&root, &id).unwrap().files;
            assert_eq!(problems.len(), 1, "{source}");
            let chunk = u64::from(CHUNK_SIZE);
            let read = |at: u64, len| fs_read_range(&root, &id, "/b.bin", at, len);
            let expected = |at: u64, len: u64| wide()[at as usize..(at + len) as usize].to_vec();
            for (at, len) in [(0, chunk), (2 * chunk, 100)] {
                assert!(
                    read(at, len).unwrap() == expected(at, len),
                    "{source}: {at}"
                );
            }
            assert!(read(chunk, chunk).is_err(), "{source}");
            close_vault(&root, &id).unwrap();
        }
    }
}
