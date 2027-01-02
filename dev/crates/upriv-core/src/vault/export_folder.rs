//! The folder a person chose for an export, and the one file an export
//! writes there: a vault `.zip`, `.7z`, or plain-text `.zip`, the backups of a
//! vault, or the data-folder zip.
//!
//! The file is written as `<file>.<random>.upriv-part` ([`partial_name`]) and
//! renamed into place once it is complete. A file already using the name is
//! never replaced: the data-folder zip refuses that name (its window asks for
//! another), and a vault or backup export takes the next free number
//! (`Notes-upriv_2.zip`).

use std::io::ErrorKind;
use std::panic::AssertUnwindSafe;
use std::path::{Path, PathBuf};

use crate::error::{Result, UprivError};
use crate::folder_probe::{room_for, FolderState};
use crate::host_fs::HostFsQuery;
use crate::paths::DataFolder;
use crate::renames::{rename_durable, RenameError};
use crate::runtime_state::UnfinishedWork;
use crate::session::Job;

use super::partial::clear_export;
use super::unfinished::{forget_file, partial_work, reserve_file};

/// Suffix of an export file that is still being written.
pub(super) const PART_SUFFIX: &str = ".upriv-part";

/// The name `file_name` is written under. Its random piece is this export's
/// alone, so nothing else ever makes a file there: a sweep after a crash never
/// meets a file of the person's under the name its record holds.
fn partial_name(file_name: &str) -> String {
    let piece = u32::from_le_bytes(crate::store::random_bytes());
    format!("{file_name}.{piece:08x}{PART_SUFFIX}")
}

/// Refuse a folder inside a `.upriv`, including a picked Android tree whose
/// address is, and a path that leads to no folder now.
pub(super) fn check_export_folder(root: &DataFolder, dest_dir: &Path) -> Result<()> {
    // A picked Android folder is reached at its tree's root. Its tree address
    // says whether it sits inside a `.upriv`.
    let picked_tree = crate::host_fs::tree_uri_of(dest_dir);
    if crate::paths::path_is_under_reserved_upriv_tree(dest_dir)
        || picked_tree
            .is_some_and(|uri| crate::paths::path_is_under_reserved_upriv_tree(Path::new(&uri)))
        || crate::paths::is_inside_upriv_of(dest_dir, root.root())
    {
        return Err(UprivError::ExportDestinationReserved(
            dest_dir.to_path_buf(),
        ));
    }
    if !dest_dir.host_is_dir() {
        return Err(UprivError::ExportFolderNotFound(dest_dir.to_path_buf()));
    }
    Ok(())
}

/// One export file in the chosen folder, and the partial it is renamed from.
pub(super) struct ExportFile {
    pub(super) dir: PathBuf,
    pub(super) dest: PathBuf,
    pub(super) partial: PathBuf,
}

impl ExportFile {
    pub(super) fn new(dir: &Path, file_name: &str) -> Self {
        Self {
            dir: dir.to_path_buf(),
            dest: dir.join(file_name),
            partial: dir.join(partial_name(file_name)),
        }
    }

    /// A file already has the name.
    pub(super) fn is_taken(&self) -> bool {
        self.dest.host_exists()
    }

    /// Flush the finished partial and give it its name ([`name_export`]). A
    /// file that arrived under the name meanwhile fails with `AlreadyExists`.
    pub(super) fn install(&self) -> Result<()> {
        crate::paths::sync_file_durable(&self.partial)?;
        Ok(name_export(&self.partial, &self.dest)?)
    }
}

/// Rename the finished `partial` to `dest`, on the disk once this returns. A
/// name that may not be there takes the export back to `partial`, which the
/// caller clears: a file that a power cut can still empty is no copy to keep.
fn name_export(partial: &Path, dest: &Path) -> std::result::Result<(), RenameError> {
    let named = rename_durable(partial, dest);
    if matches!(named, Err(RenameError::Unflushed(_))) {
        // Unflushed, since nothing keeps the file from here on.
        let _ = crate::host_fs::rename_unflushed(dest, partial);
    }
    named
}

/// Highest number a taken export name takes before the export gives up.
const EXPORT_NAME_NUMBER_MAX: u32 = 9_999;

/// An export file name that takes a number while it is taken:
/// `Notes-upriv.zip`, then `Notes-upriv_2.zip`, `Notes-upriv_3.zip`, …
pub(super) struct NumberedExportName {
    stem: String,
    extension: String,
}

impl NumberedExportName {
    pub(super) fn new(stem: &str, extension: &str) -> Self {
        Self {
            stem: stem.to_string(),
            extension: extension.to_string(),
        }
    }

    /// The name with `number` added, without its extension; `1` is the name
    /// itself.
    pub(super) fn stem(&self, number: u32) -> String {
        if number <= 1 {
            self.stem.clone()
        } else {
            format!("{}_{number}", self.stem)
        }
    }

    /// [`Self::stem`] with the extension.
    pub(super) fn file_name(&self, number: u32) -> String {
        format!("{}.{}", self.stem(number), self.extension)
    }

    /// The first number from `from` with no file under its name in `dir`.
    pub(super) fn first_free(&self, dir: &Path, from: u32) -> Result<u32> {
        (from.max(1)..=EXPORT_NAME_NUMBER_MAX)
            .find(|&number| !dir.join(self.file_name(number)).host_exists())
            .ok_or_else(|| {
                std::io::Error::new(ErrorKind::AlreadyExists, "no free export file name").into()
            })
    }

    /// Flush the finished `partial` and give it the name with `number`, or
    /// with the next free number when a file arrived under it meanwhile.
    /// An existing file is never replaced. Returns where it went and its number.
    pub(super) fn install(
        &self,
        dir: &Path,
        partial: &Path,
        mut number: u32,
    ) -> Result<(PathBuf, u32)> {
        crate::paths::sync_file_durable(partial)?;
        loop {
            let dest = dir.join(self.file_name(number));
            match name_export(partial, &dest) {
                Ok(()) => return Ok((dest, number)),
                Err(error) if error.is_name_taken() => {
                    number = self.first_free(dir, number + 1)?;
                }
                Err(error) => return Err(error.into()),
            }
        }
    }
}

/// The file a vault or backup export wrote.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExportedFile {
    pub path: PathBuf,
    pub size: u64,
    /// `1` for the export's own name; higher when that name was taken and the
    /// file got this number (`Notes-upriv_2.zip`).
    pub number: u32,
    /// Logical paths of the files a `.7z` or plain-text `.zip` kept with zeros
    /// where their data was missing or damaged. Empty for a zip of `store/`
    /// and a backup export, which copy ciphertext as it is.
    pub unreadable: Vec<String>,
    /// How many parts of the backups a backup export copied were damaged:
    /// each went in as it was. Zero for a vault export.
    pub parts_damaged: usize,
}

/// Where a numbered export goes: the first free name in the chosen folder,
/// and the partial it is written as.
pub(super) struct NumberedExportTarget {
    dir: PathBuf,
    name: NumberedExportName,
    number: u32,
    partial: PathBuf,
}

impl NumberedExportTarget {
    pub(super) fn new(dest_dir: &Path, name: NumberedExportName) -> Result<Self> {
        let number = name.first_free(dest_dir, 1)?;
        let partial = dest_dir.join(partial_name(&name.file_name(number)));
        Ok(Self {
            dir: dest_dir.to_path_buf(),
            name,
            number,
            partial,
        })
    }

    /// The free name this export plans, without its extension: the outer
    /// package folder inside it. A file that takes that name while the export
    /// is written moves the export to the next number, and only the file name
    /// changes.
    pub(super) fn stem(&self) -> String {
        self.name.stem(self.number)
    }

    /// [`require_export_room`] in the chosen folder.
    pub(super) fn require_room(&self, bytes: u64) -> Result<()> {
        require_export_room(&self.dir, bytes)
    }

    /// Write the export into its partial with `write`, then move it to its
    /// free name. The partial is recorded as `work` before its first byte
    /// ([`reserve_file`]). On any failure it is removed; a failure after a
    /// stop reads as the stop.
    pub(super) fn write(
        &self,
        root: &DataFolder,
        job: &Job,
        work: UnfinishedWork,
        write: impl FnOnce(&Path, crate::host_fs::File) -> Result<u64>,
    ) -> Result<ExportedFile> {
        let removal = partial_work(work);
        self.write_clearing(root, job, work, write, |partial, record| {
            clear_export(root, partial, removal, record)
        })
    }

    /// [`Self::write`], with `clear` deciding how a failure gets rid of the
    /// partial. `clear` returns false while the partial is still there, so its
    /// record stays for the next launch. Readable tree exports instead report
    /// a manual cleanup warning. A panic clears the partial too, then
    /// goes on up to the job, which logs it.
    pub(super) fn write_clearing(
        &self,
        root: &DataFolder,
        job: &Job,
        work: UnfinishedWork,
        write: impl FnOnce(&Path, crate::host_fs::File) -> Result<u64>,
        clear: impl FnOnce(&Path, &crate::runtime_state::UnfinishedFileRecord) -> bool,
    ) -> Result<ExportedFile> {
        let (file, record) = reserve_file(root, work, &self.partial, job)?;
        let installed = std::panic::catch_unwind(AssertUnwindSafe(|| {
            let size = job.settle(write(&self.partial, file))?;
            if !record.owns(&self.partial) {
                return Err(std::io::Error::from(ErrorKind::InvalidData).into());
            }
            // Every byte is in: the flush and the rename finish, and a stop
            // from here on is refused rather than taken and then ignored.
            job.final_step()?;
            let (path, number) = self.name.install(&self.dir, &self.partial, self.number)?;
            Ok(ExportedFile {
                path,
                size,
                number,
                unreadable: Vec::new(),
                parts_damaged: 0,
            })
        }));
        let installed = match installed {
            Ok(installed) => installed,
            Err(panic) => {
                if record.owns(&self.partial) && clear(&self.partial, &record) {
                    forget_file(root, &record);
                }
                std::panic::resume_unwind(panic)
            }
        };
        let partial_gone =
            installed.is_ok() || (record.owns(&self.partial) && clear(&self.partial, &record));
        if partial_gone {
            forget_file(root, &record);
        } else if record.plain_tree_export() {
            return Err(UprivError::PlainExportCleanupFailed);
        }
        installed.map_err(|error| unreachable_folder_as_io(no_room(error), root))
    }
}

/// Refuse a file of `bytes` that `dir` has no room for, before its first byte.
pub(super) fn require_export_room(dir: &Path, bytes: u64) -> Result<()> {
    match room_for(dir, bytes) {
        FolderState::NoRoom => Err(UprivError::ExportSpaceShort),
        FolderState::FileTooLarge => Err(UprivError::ExportFileTooLarge),
        _ => Ok(()),
    }
}

/// A write the drive had no room for, by its reason; any other error as it is.
pub(super) fn no_room(error: UprivError) -> UprivError {
    match FolderState::of_failure(&error) {
        FolderState::NoRoom => UprivError::ExportSpaceShort,
        FolderState::FileTooLarge => UprivError::ExportFileTooLarge,
        _ => error,
    }
}

/// `taken` for an `AlreadyExists` failure of [`ExportFile::install`]; any other
/// error as it is.
pub(super) fn name_taken_as(error: UprivError, taken: impl FnOnce() -> UprivError) -> UprivError {
    match error {
        UprivError::Io(io) if io.kind() == ErrorKind::AlreadyExists => taken(),
        other => other,
    }
}

/// A picked Android folder whose drive stops answering fails the export like
/// any write error. Only a data folder that stops answering stays unreachable,
/// which asks the person to reconnect it.
pub(super) fn unreachable_folder_as_io(error: UprivError, root: &DataFolder) -> UprivError {
    match error {
        UprivError::Io(io) if crate::host_fs::is_unreachable(&io) && root.root().host_is_dir() => {
            UprivError::Io(std::io::Error::new(io.kind(), io.to_string()))
        }
        other => other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::data_folder_with;

    #[test]
    fn a_folder_inside_a_upriv_is_refused() {
        let (_tmp, root) = data_folder_with(&[]);
        let inside = root.root().join(".upriv/other");
        crate::host_fs::create_dir_all(&inside).unwrap();
        assert!(matches!(
            check_export_folder(&root, &inside),
            Err(UprivError::ExportDestinationReserved(_))
        ));
        let other = tempfile::tempdir().unwrap();
        let other_upriv = other.path().join(".upriv");
        crate::host_fs::create_dir_all(&other_upriv).unwrap();
        assert!(matches!(
            check_export_folder(&root, &other_upriv),
            Err(UprivError::ExportDestinationReserved(_))
        ));
        check_export_folder(&root, other.path()).unwrap();
    }

    #[test]
    fn a_missing_folder_is_refused() {
        let (_tmp, root) = data_folder_with(&[]);
        let gone = tempfile::tempdir().unwrap().path().join("gone");
        assert!(matches!(
            check_export_folder(&root, &gone),
            Err(UprivError::ExportFolderNotFound(path)) if path == gone
        ));
    }

    #[test]
    fn two_exports_to_one_name_never_share_a_partial() {
        let dir = tempfile::tempdir().unwrap();
        let name = || NumberedExportName::new("Notes-upriv", "zip");
        let partials = [0; 2].map(|_| NumberedExportTarget::new(dir.path(), name()).unwrap());
        assert_eq!(partials[0].stem(), partials[1].stem());
        assert_ne!(partials[0].partial, partials[1].partial);
        for target in partials {
            let partial = target.partial.file_name().unwrap().to_str().unwrap();
            let piece = partial.strip_prefix("Notes-upriv.zip.").unwrap();
            let piece = piece.strip_suffix(PART_SUFFIX).unwrap();
            assert!(piece.len() == 8 && piece.bytes().all(|byte| byte.is_ascii_hexdigit()));
        }
    }

    #[test]
    fn a_file_under_the_name_takes_it_and_install_never_replaces() {
        let dir = tempfile::tempdir().unwrap();
        let file = ExportFile::new(dir.path(), "Notes.zip");
        crate::host_fs::write(&file.partial, b"half").unwrap();
        assert!(!file.is_taken());
        crate::host_fs::write(&file.dest, b"older").unwrap();
        assert!(file.is_taken());
        let refused = file.install().map_err(|error| {
            name_taken_as(error, || {
                UprivError::DataFolderExportNameTaken(file.dest.clone())
            })
        });
        assert!(matches!(
            refused,
            Err(UprivError::DataFolderExportNameTaken(_))
        ));
        assert_eq!(crate::host_fs::read(&file.dest).unwrap(), b"older");
    }

    #[test]
    fn a_taken_name_takes_the_next_free_number() {
        let dir = tempfile::tempdir().unwrap();
        let name = NumberedExportName::new("My notes-upriv", "zip");
        assert_eq!(name.file_name(1), "My notes-upriv.zip");
        assert_eq!(name.file_name(3), "My notes-upriv_3.zip");
        assert_eq!(name.stem(3), "My notes-upriv_3");
        assert_eq!(name.first_free(dir.path(), 1).unwrap(), 1);

        crate::host_fs::write(dir.path().join("My notes-upriv.zip"), b"older").unwrap();
        crate::host_fs::write(dir.path().join("My notes-upriv_2.zip"), b"older").unwrap();
        assert_eq!(name.first_free(dir.path(), 1).unwrap(), 3);
        let target = NumberedExportTarget::new(dir.path(), name).unwrap();
        assert_eq!(target.stem(), "My notes-upriv_3");
    }

    #[test]
    fn a_file_that_arrives_meanwhile_moves_the_export_to_the_next_number() {
        let dir = tempfile::tempdir().unwrap();
        let name = NumberedExportName::new("My notes-sevenzip", "7z");
        let partial = dir.path().join(partial_name("My notes-sevenzip.7z"));
        crate::host_fs::write(&partial, b"export").unwrap();
        crate::host_fs::write(dir.path().join("My notes-sevenzip.7z"), b"arrived").unwrap();

        let (dest, number) = name.install(dir.path(), &partial, 1).unwrap();
        assert_eq!(
            (dest.clone(), number),
            (dir.path().join("My notes-sevenzip_2.7z"), 2)
        );
        assert_eq!(crate::host_fs::read(&dest).unwrap(), b"export");
        assert_eq!(
            crate::host_fs::read(dir.path().join("My notes-sevenzip.7z")).unwrap(),
            b"arrived"
        );
        assert!(!partial.host_exists());
    }

    #[test]
    fn install_moves_the_finished_file_into_place() {
        let dir = tempfile::tempdir().unwrap();
        let file = ExportFile::new(dir.path(), "Notes.7z");
        crate::host_fs::write(&file.partial, b"done").unwrap();
        file.install().unwrap();
        assert_eq!(crate::host_fs::read(&file.dest).unwrap(), b"done");
        assert!(!file.partial.host_exists());
    }

    /// A power cut could still take the name or the file away, so the export
    /// failed: its file goes back to the partial, which the caller clears.
    #[cfg(unix)]
    #[test]
    fn a_name_that_may_not_be_on_the_disk_is_no_export() {
        let dir = tempfile::tempdir().unwrap();
        let file = ExportFile::new(dir.path(), "Notes.7z");
        crate::host_fs::write(&file.partial, b"done").unwrap();
        crate::paths::fail_name_flushes(1);
        assert!(file.install().is_err());
        assert!(!file.dest.host_exists());

        let name = NumberedExportName::new("Notes", "7z");
        crate::paths::fail_name_flushes(1);
        assert!(name.install(dir.path(), &file.partial, 1).is_err());
        assert!(!file.dest.host_exists());
        assert_eq!(crate::host_fs::read(&file.partial).unwrap(), b"done");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn an_export_takes_its_name_in_a_folder_with_plain_renames_only() {
        let dir = tempfile::tempdir().unwrap();
        let name = NumberedExportName::new("Notes", "7z");
        let partial = dir.path().join(partial_name("Notes.7z"));
        crate::host_fs::write(&partial, b"export").unwrap();
        crate::host_fs::write(dir.path().join("Notes.7z"), b"arrived").unwrap();
        let (dest, number) = crate::host_fs::with_plain_renames_only(|| {
            name.install(dir.path(), &partial, 1).unwrap()
        });
        assert_eq!(number, 2);
        assert_eq!(crate::host_fs::read(dest).unwrap(), b"export");
        assert!(!partial.host_exists());
    }

    #[test]
    fn the_flush_and_rename_are_the_last_step_and_refuse_a_stop() {
        use crate::session::stop_job;
        use crate::test_support::test_job_id;

        let (_tmp, root) = data_folder_with(&[]);
        let dir = tempfile::tempdir().unwrap();
        let target = |dir: &Path| {
            NumberedExportTarget::new(dir, NumberedExportName::new("Notes-upriv", "zip")).unwrap()
        };
        let id = test_job_id();
        let job = Job::start(&id).unwrap();
        let written = target(dir.path())
            .write(&root, &job, UnfinishedWork::VaultExport, |_, mut file| {
                std::io::Write::write_all(&mut file, b"export")?;
                Ok(6)
            })
            .unwrap();
        assert_eq!(written.path, dir.path().join("Notes-upriv.zip"));
        assert!(matches!(stop_job(&id), Err(UprivError::JobNotStoppable)));

        // A stop that arrives while the bytes go in still ends the export.
        let id = test_job_id();
        let job = Job::start(&id).unwrap();
        let stopped =
            target(dir.path()).write(&root, &job, UnfinishedWork::VaultExport, |_, mut file| {
                std::io::Write::write_all(&mut file, b"half")?;
                stop_job(&id)?;
                Ok(4)
            });
        assert!(matches!(stopped, Err(UprivError::JobStopped)));
        crate::vault::wait_for_partials();
        let names: Vec<String> = crate::host_fs::read_dir(dir.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, ["Notes-upriv.zip"]);
    }

    /// A phone can show the partial under another file identity once it is
    /// opened only to read. The export still installs the file it wrote, and
    /// removes it after a stop.
    #[cfg(unix)]
    #[test]
    fn an_export_into_a_picked_tree_knows_its_own_partial() {
        use crate::host_fs::test_bridge::TreeMounted;
        use crate::session::stop_job;
        use crate::test_support::test_job_id;

        let (_tmp, root) = data_folder_with(&[]);
        let tree = TreeMounted::new(
            "content://com.android.externalstorage.documents/tree/primary%3AExports",
        );
        let export = |stops: bool| {
            let id = test_job_id();
            let job = Job::start(&id).unwrap();
            NumberedExportTarget::new(&tree.root, NumberedExportName::new("Notes-upriv", "zip"))
                .unwrap()
                .write(&root, &job, UnfinishedWork::VaultExport, |_, mut file| {
                    std::io::Write::write_all(&mut file, b"export")?;
                    if stops {
                        stop_job(&id)?;
                    }
                    Ok(6)
                })
        };

        let written = export(false).unwrap().path;
        assert_eq!(written, tree.root.join("Notes-upriv.zip"));
        assert!(matches!(export(true), Err(UprivError::JobStopped)));
        crate::vault::wait_for_partials();
        assert_eq!(tree.names(), ["Notes-upriv.zip"]);
        assert!(crate::runtime_state::load_runtime_state(&root)
            .unwrap()
            .unfinished_files
            .is_empty());
    }

    #[test]
    fn a_panic_in_the_write_still_clears_the_partial_and_its_record() {
        let (_tmp, root) = data_folder_with(&[]);
        let dir = tempfile::tempdir().unwrap();
        let target = NumberedExportTarget::new(
            dir.path(),
            NumberedExportName::new("Notes-plain-text", "zip"),
        )
        .unwrap();
        let job = Job::start(&crate::test_support::test_job_id()).unwrap();
        let panicked = std::panic::catch_unwind(AssertUnwindSafe(|| {
            target.write(
                &root,
                &job,
                UnfinishedWork::PlainExport,
                |_, mut file| -> Result<u64> {
                    std::io::Write::write_all(&mut file, b"readable")?;
                    panic!("the export went wrong")
                },
            )
        }));
        assert!(panicked.is_err());
        crate::vault::wait_for_partials();
        assert_eq!(crate::host_fs::read_dir(dir.path()).unwrap().count(), 0);
        assert!(crate::runtime_state::load_runtime_state(&root)
            .unwrap()
            .unfinished_files
            .is_empty());
    }
}
