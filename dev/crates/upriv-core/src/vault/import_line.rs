//! The files of an import that wait to go into the vault.
//!
//! An import writes each file into a blob of its own, and the index names the
//! file only once that blob is on the disk ([`super::fs::confirm_imports`]).
//! A drive takes about as long to tell so of one file as of a hundred that ask
//! together ([`super::new_files`]), so written files wait in a line and go in
//! groups.
//!
//! An import that writes all of its files, from a folder or an archive, has a
//! line of its own, with one thread that confirms while it writes
//! ([`confirm_in_groups`]). More files are on their way there, so a group
//! waits for the line to fill, for [`GATHER`] at most. The file manager's
//! files each come in a call of their own, and the calls into one open vault
//! share its line ([`CallLine`]): one of those that wait confirms everything
//! that waits when the group before it is in. A lone file waits for nothing
//! there, and a slow drive gets large groups by itself.

use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, Sender, TryRecvError};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use crate::error::{Result, UprivError};
use crate::paths::DataFolder;
use crate::session::{lock_table, Job};

use super::fs::{confirm_imports, require_open, write_import, WrittenImport};
use super::new_files::ClosedTogether;

/// The most files in an import's line, the ones being confirmed too, and the
/// most bytes of ciphertext that wait there, before the import stops writing.
/// What a stop or a crash keeps out of the vault stays small, and so does what
/// is open at once: a file in the line holds its blob open, and on Linux the
/// blob's folder too, of the 1024 a program may usually open there. A hard
/// disk also moves less when no small file is written while a full group is
/// confirmed; large ones, which fill the line by their bytes, go on.
pub(super) const LINE_FILES: usize = 128;
const LINE_BYTES: u64 = 64 * 1024 * 1024;

/// How long a group waits for the line to fill while the import still writes.
/// A group costs the drive about the same however many files it has, so many
/// small groups take longer than a few full ones.
const GATHER: Duration = Duration::from_secs(1);

/// The line of an import that writes all of its files
/// ([`confirm_in_groups`]).
pub(super) struct ImportLine {
    /// The folder of the open vault the files go into.
    vault_dir: PathBuf,
    state: Mutex<LineState>,
    changed: Condvar,
}

#[derive(Default)]
struct LineState {
    waiting: Vec<WrittenImport>,
    /// The bytes of the blobs in `waiting`.
    bytes: u64,
    /// How many files the group being confirmed has.
    confirming: usize,
    /// The import writes no more files.
    written: bool,
    /// No group is confirmed any more: a stop or a failure ended that.
    closed: bool,
}

impl LineState {
    fn is_full(&self) -> bool {
        self.waiting.len() + self.confirming >= LINE_FILES || self.bytes >= LINE_BYTES
    }
}

impl ImportLine {
    fn new(vault_dir: PathBuf) -> Self {
        Self {
            vault_dir,
            state: Mutex::default(),
            changed: Condvar::new(),
        }
    }

    /// Write the file at `logical`, whose folder the import made, and leave
    /// it in the line for its group. `size_hint` is the size its source tells
    /// ([`write_import`]). Waits while the line is full. Once nothing confirms
    /// any more this answers `JobStopped`, whatever ended that, which is what
    /// [`confirm_in_groups`] answers.
    pub(super) fn write(
        &self,
        logical: &str,
        reader: &mut (impl io::Read + ?Sized),
        size_hint: u64,
    ) -> Result<()> {
        let (parent, name) = logical.rsplit_once('/').unwrap_or(("", logical));
        let dir = &self.vault_dir;
        let file = write_import(dir, parent, name, reader, size_hint, UprivError::from)?;
        self.push(file)
    }

    fn push(&self, file: WrittenImport) -> Result<()> {
        let mut state = self.wait_while(|state| state.is_full() && !state.closed);
        if state.closed {
            return Err(UprivError::JobStopped);
        }
        state.bytes = state.bytes.saturating_add(file.bytes());
        state.waiting.push(file);
        drop(state);
        self.changed.notify_all();
        Ok(())
    }

    /// Everything that waits, asked for once the group before it is confirmed:
    /// when the line is full, when the import writes no more, or [`GATHER`]
    /// after something waits. `None` once the import writes no more and
    /// nothing waits.
    fn next_group(&self) -> Option<Vec<WrittenImport>> {
        lock_table(&self.state).confirming = 0;
        self.changed.notify_all();
        let state = self.wait_while(|state| state.waiting.is_empty() && !state.written);
        let gathers = |state: &mut LineState| !state.is_full() && !state.written;
        let gathered = self.changed.wait_timeout_while(state, GATHER, gathers);
        let (mut state, _) = gathered.unwrap_or_else(PoisonError::into_inner);
        let group = std::mem::take(&mut state.waiting);
        state.bytes = 0;
        state.confirming = group.len();
        drop(state);
        self.changed.notify_all();
        (!group.is_empty()).then_some(group)
    }

    fn wait_while(&self, waits: impl Fn(&LineState) -> bool) -> MutexGuard<'_, LineState> {
        self.changed
            .wait_while(lock_table(&self.state), |state| waits(state))
            .unwrap_or_else(PoisonError::into_inner)
    }

    /// Confirm group after group until the import writes no more and nothing
    /// waits, counting in `files` each file the vault took. Ends early at the
    /// stop of `job`, and at the first failure.
    fn confirm_groups(&self, job: &Job, files: &mut usize) -> Result<()> {
        while let Some(group) = self.next_group() {
            let group = confirm_imports(&self.vault_dir, group, &|| job.ensure_running())?;
            let mut refused = Ok(());
            for file in group.files {
                match file {
                    Ok(_) => *files += 1,
                    Err(error) => refused = refused.and(Err(error)),
                }
            }
            refused.and(group.seal)?;
        }
        Ok(())
    }
}

impl Drop for ImportLine {
    /// What a stop or a failure left waiting goes with its blobs.
    fn drop(&mut self) {
        let waiting = std::mem::take(&mut lock_table(&self.state).waiting);
        drop(ClosedTogether(waiting));
    }
}

/// Changes its line when dropped, so neither side waits for one that ended,
/// after a panic too.
struct AtEnd<'l>(&'l ImportLine, fn(&mut LineState));

impl Drop for AtEnd<'_> {
    fn drop(&mut self) {
        self.1(&mut lock_table(&self.0.state));
        self.0.changed.notify_all();
    }
}

/// What the vault took of an import that writes all of its files.
pub(super) struct ConfirmedImport {
    /// The files that are in.
    pub(super) files: usize,
    /// Whether every file the import wrote is in, or what ended the import
    /// ([`import_end`]).
    pub(super) end: Result<()>,
}

/// Run `write`, which writes the files of an import into the open vault
/// `vault_id` ([`ImportLine::write`]), while a thread confirms them in groups.
/// However `write` ends, the files that wait by then still go in, unless
/// `job` is stopped. A write into the vault that fails is the job's answer
/// ([`Job::import_write`]). An error here means that nothing was written.
pub(super) fn confirm_in_groups(
    root: &DataFolder,
    vault_id: &str,
    job: &Job,
    write: impl FnOnce(&ImportLine) -> Result<()>,
) -> Result<ConfirmedImport> {
    let line = &ImportLine::new(require_open(root, vault_id)?);
    std::thread::scope(|scope| {
        let confirm = std::thread::Builder::new()
            .name("upriv-confirm".into())
            .spawn_scoped(scope, move || {
                let _closed = AtEnd(line, |state| state.closed = true);
                let mut files = 0;
                let end = line.confirm_groups(job, &mut files);
                (files, job.import_write(end))
            })?;
        let written = {
            let _written = AtEnd(line, |state| state.written = true);
            write(line)
        };
        let (files, confirmed) = confirm
            .join()
            .unwrap_or_else(|panic| std::panic::resume_unwind(panic));
        Ok(ConfirmedImport {
            files,
            end: import_end([confirmed, written]),
        })
    })
}

/// What ends an import whose parts, which run at the same time, ended as
/// `ends` tell. A file the vault did not take comes first, then the chosen
/// item that went away, and the stop last: a part also ends as stopped
/// because another one failed.
pub(super) fn import_end(ends: impl IntoIterator<Item = Result<()>>) -> Result<()> {
    let weight = |end: &Result<()>| match end {
        Ok(()) => 0,
        Err(UprivError::JobStopped) => 1,
        Err(UprivError::ImportSourceGone) => 2,
        Err(_) => 3,
    };
    let mut first = Ok(());
    for end in ends {
        if weight(&end) > weight(&first) {
            first = end;
        }
    }
    first
}

/// The line of one open vault for files that each come in a call of their
/// own. Each call leaves its file and waits for its turn. The first to get it
/// confirms everything that waits, its own file too, and answers each of those
/// calls: a call whose turn comes later finds its answer, or confirms the
/// group that gathered meanwhile.
#[derive(Default)]
pub(crate) struct CallLine {
    waiting: Mutex<Vec<(WrittenImport, WaitingCall)>>,
    turn: Mutex<()>,
}

struct WaitingCall {
    /// The stop of the call's job.
    stop: Arc<AtomicBool>,
    /// Takes the path the file took and the tree revision.
    answer: Sender<Result<(String, u64)>>,
}

impl CallLine {
    /// Put `file`, which the call `job` wrote, in the open vault at
    /// `vault_dir`. Answers the path it took and the tree revision. A stop
    /// that comes once the file is written may still find it in the vault.
    pub(super) fn confirm(
        &self,
        vault_dir: &Path,
        file: WrittenImport,
        job: &Job,
    ) -> Result<(String, u64)> {
        let (answer, answered) = channel();
        let stop = job.stop_flag();
        lock_table(&self.waiting).push((file, WaitingCall { stop, answer }));
        let _turn = lock_table(&self.turn);
        let answer = answered.try_recv().or_else(|none| match none {
            TryRecvError::Empty => {
                self.confirm_waiting(vault_dir);
                answered.try_recv()
            }
            // The call that took the file ended in a panic.
            TryRecvError::Disconnected => Err(none),
        });
        answer.unwrap_or_else(|none| Err(io::Error::other(none).into()))
    }

    /// Confirm the files of every call that waits, as one group, and answer
    /// each call. The group goes on while one of its calls does.
    fn confirm_waiting(&self, vault_dir: &Path) {
        let waiting = std::mem::take(&mut *lock_table(&self.waiting));
        let (files, calls): (Vec<_>, Vec<_>) = waiting.into_iter().unzip();
        let go_on = || {
            let stopped = |call: &WaitingCall| call.stop.load(Ordering::Relaxed);
            if calls.iter().all(stopped) {
                return Err(UprivError::JobStopped);
            }
            Ok(())
        };
        let answers: Vec<_> = match confirm_imports(vault_dir, files, &go_on) {
            // A seal that failed leaves the files staged for the batch's
            // timer, which tries again and logs.
            Ok(group) => group
                .files
                .into_iter()
                .map(|path| Ok((path?, group.revision)))
                .collect(),
            Err(error) => calls.iter().map(|_| Err(same_failure(&error))).collect(),
        };
        for (call, answer) in calls.iter().zip(answers) {
            let _ = call.answer.send(answer);
        }
    }
}

/// `error`, which ended a whole group, for one of its calls: with the
/// system's code, which tells a full disk.
fn same_failure(error: &UprivError) -> UprivError {
    match error {
        UprivError::JobStopped => UprivError::JobStopped,
        UprivError::VaultNotOpen(vault) => UprivError::VaultNotOpen(vault.clone()),
        UprivError::VaultStoreInvalid { path, detail } => UprivError::VaultStoreInvalid {
            path: path.clone(),
            detail: detail.clone(),
        },
        UprivError::Io(error) => match error.raw_os_error() {
            Some(code) => io::Error::from_raw_os_error(code).into(),
            None => io::Error::new(error.kind(), error.to_string()).into(),
        },
        other => io::Error::other(other.to_string()).into(),
    }
}

#[cfg(test)]
mod tests {
    use std::panic::{catch_unwind, AssertUnwindSafe};
    use std::time::Duration;

    use super::*;
    use crate::session::stop_job;
    use crate::test_support::{
        data_folder_with, open_vault_files, quiet_config, test_job_id, wait_for_files, FAST_KDF,
    };
    use crate::vault::fs::{fs_read_file, fs_tree_revision};
    use crate::vault::{close_vault, create_vault, open_vault};

    const PW: &[u8] = b"pass-word-ok";

    /// A data folder with the open vault `notes`, and that vault's folder.
    fn open_notes() -> (tempfile::TempDir, DataFolder, PathBuf) {
        let (tmp, root) = data_folder_with(&[]);
        create_vault(&root, quiet_config("notes", "Notes"), PW, FAST_KDF).unwrap();
        open_vault(&root, "notes", PW).unwrap();
        let dir = root.vault_dir("notes").unwrap();
        (tmp, root, dir)
    }

    /// Where the blobs of the vault at `dir` are.
    fn data(dir: &Path) -> PathBuf {
        dir.join(crate::paths::STORE_DIR_NAME)
            .join(crate::store::DATA_DIR_NAME)
    }

    fn blobs(dir: &Path) -> usize {
        std::fs::read_dir(data(dir))
            .unwrap()
            .map(|shard| std::fs::read_dir(shard.unwrap().path()).unwrap().count())
            .sum()
    }

    /// Write the file `name`, which holds its name.
    fn write(line: &ImportLine, name: &str) -> Result<()> {
        line.write(name, &mut name.as_bytes(), 0)
    }

    /// Write files until the line takes no more, and answer why.
    fn write_until_refused(line: &ImportLine) -> Result<()> {
        let refused = (0..4 * LINE_FILES).find_map(|_| write(line, "more.txt").err());
        Err(refused.expect("nothing ended the import"))
    }

    /// The file `name`, which holds its name, written and in no line yet.
    fn written(dir: &Path, name: &str) -> WrittenImport {
        write_import(dir, "", name, &mut name.as_bytes(), 0, UprivError::from).unwrap()
    }

    #[test]
    fn every_file_the_import_wrote_is_in_when_it_ends() {
        let (_tmp, root, _) = open_notes();
        let names: Vec<_> = (0..2 * LINE_FILES).map(|at| format!("{at}.txt")).collect();
        let copied = confirm_in_groups(&root, "notes", &Job::untracked(), |line| {
            names.iter().try_for_each(|name| write(line, name))
        })
        .unwrap();
        copied.end.unwrap();
        assert_eq!(copied.files, names.len());
        assert_eq!(open_vault_files(&root, "notes").len(), names.len());
        for name in &names {
            let read = fs_read_file(&root, "notes", &format!("/{name}")).unwrap();
            assert_eq!(read, name.as_bytes());
        }
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_line_is_full_at_its_most_files_or_bytes_and_the_next_file_waits() {
        let (_tmp, root, dir) = open_notes();
        let line = ImportLine::new(dir);
        // An empty file has no blob, so nothing is open for it.
        let empty = || line.write("empty", &mut io::empty(), 0).unwrap();
        (0..LINE_FILES).for_each(|_| empty());
        std::thread::scope(|scope| {
            let next = scope.spawn(empty);
            let waits = || {
                std::thread::sleep(Duration::from_millis(50));
                !next.is_finished()
            };
            assert!(waits(), "the line is full");
            assert_eq!(line.next_group().unwrap().len(), LINE_FILES);
            assert!(waits(), "the group is not confirmed yet");
            // Asking for the next group tells that this one is.
            assert_eq!(line.next_group().unwrap().len(), 1);
            next.join().unwrap();
        });
        let bytes = LineState {
            bytes: LINE_BYTES,
            ..LineState::default()
        };
        assert!(bytes.is_full());
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_stop_keeps_the_files_that_are_in_and_leaves_no_blob_of_the_others() {
        let (_tmp, root, dir) = open_notes();
        let before = blobs(&dir);
        let job_id = test_job_id();
        let job = Job::start(&job_id).unwrap();
        let copied = confirm_in_groups(&root, "notes", &job, |line| {
            write(line, "a.txt")?;
            wait_for_files(&root, "notes", 1);
            stop_job(&job_id)?;
            write_until_refused(line)
        })
        .unwrap();
        assert!(matches!(copied.end, Err(UprivError::JobStopped)));
        assert_eq!(copied.files, 1);
        assert_eq!(open_vault_files(&root, "notes"), ["a.txt"]);
        assert_eq!(blobs(&dir), before + 1);
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn what_a_lost_source_left_written_still_goes_in() {
        let (_tmp, root, _) = open_notes();
        let copied = confirm_in_groups(&root, "notes", &Job::untracked(), |line| {
            write(line, "a.txt")?;
            write(line, "b.txt")?;
            Err(UprivError::ImportSourceGone)
        })
        .unwrap();
        assert!(matches!(copied.end, Err(UprivError::ImportSourceGone)));
        assert_eq!(copied.files, 2);
        assert_eq!(open_vault_files(&root, "notes"), ["a.txt", "b.txt"]);
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_failed_group_ends_the_import_with_none_of_its_files_named() {
        let (_tmp, root, dir) = open_notes();
        let before = blobs(&dir);
        let line = ImportLine::new(dir.clone());
        write(&line, "a.txt").unwrap();
        write(&line, "b.txt").unwrap();
        lock_table(&line.state).written = true;
        crate::paths::fail_file_flushes(1);
        let mut files = 0;
        let end = line.confirm_groups(&Job::untracked(), &mut files);
        assert!(matches!(end, Err(UprivError::Io(_))), "{end:?}");
        assert_eq!(files, 0);
        assert!(open_vault_files(&root, "notes").is_empty());
        assert_eq!(blobs(&dir), before);
        close_vault(&root, "notes").unwrap();
    }

    /// The failure is the answer, not the stop it gives the import nor one
    /// the person asked for.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_file_the_vault_did_not_take_answers_for_the_whole_import() {
        let (tmp, root, dir) = open_notes();
        let (data, away) = (data(&dir), tmp.path().join("away"));
        let job_id = test_job_id();
        let job = Job::start(&job_id).unwrap();
        let copied = confirm_in_groups(&root, "notes", &job, |line| {
            let file = written(&dir, "a.txt");
            // The folder that holds its blob is not there when its group is
            // confirmed.
            std::fs::rename(&data, &away).unwrap();
            line.push(file)?;
            let state = lock_table(&line.state);
            let (state, waited) = line
                .changed
                .wait_timeout_while(state, Duration::from_secs(30), |state| !state.closed)
                .unwrap();
            assert!(!waited.timed_out(), "the import goes on");
            drop(state);
            std::fs::rename(&away, &data).unwrap();
            stop_job(&job_id)?;
            write(line, "b.txt")
        })
        .unwrap();
        assert!(matches!(copied.end, Err(UprivError::Io(_))));
        assert_eq!(copied.files, 0);
        let settled = job.settle(copied.end);
        assert!(matches!(settled, Err(UprivError::Io(_))), "{settled:?}");
        assert!(open_vault_files(&root, "notes").is_empty());
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_panic_on_either_side_lets_the_other_one_end() {
        let (_tmp, root, dir) = open_notes();
        let writes = || {
            confirm_in_groups(&root, "notes", &Job::untracked(), |line| {
                write(line, "a.txt")?;
                panic!("test")
            })
        };
        assert!(catch_unwind(AssertUnwindSafe(writes)).is_err());

        let line = ImportLine::new(dir);
        let confirms = || {
            let _closed = AtEnd(&line, |state| state.closed = true);
            panic!("test")
        };
        assert!(catch_unwind(AssertUnwindSafe(confirms)).is_err());
        assert!(matches!(write(&line, "b.txt"), Err(UprivError::JobStopped)));
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_failed_write_answers_before_a_lost_source_and_a_stop_comes_last() {
        let stopped = || Err(UprivError::JobStopped);
        let gone = || Err(UprivError::ImportSourceGone);
        let failed = || Err(UprivError::VaultBusy);
        assert!(import_end([Ok(()), Ok(())]).is_ok());
        assert!(matches!(
            import_end([Ok(()), stopped()]),
            Err(UprivError::JobStopped)
        ));
        assert!(matches!(
            import_end([stopped(), gone()]),
            Err(UprivError::ImportSourceGone)
        ));
        assert!(matches!(
            import_end([gone(), failed(), stopped()]),
            Err(UprivError::VaultBusy)
        ));
    }

    /// What `line` answers the calls that bring `files`, which all wait for
    /// their turn while `meanwhile` runs.
    fn answers(
        dir: &Path,
        line: &CallLine,
        files: Vec<(WrittenImport, Job)>,
        meanwhile: impl FnOnce(),
    ) -> Vec<Result<(String, u64)>> {
        std::thread::scope(|scope| {
            let turn = lock_table(&line.turn);
            let calls: Vec<_> = files
                .into_iter()
                .map(|(file, job)| scope.spawn(move || line.confirm(dir, file, &job)))
                .collect();
            while lock_table(&line.waiting).len() < calls.len() {
                std::thread::sleep(Duration::from_millis(1));
            }
            meanwhile();
            drop(turn);
            calls.into_iter().map(|call| call.join().unwrap()).collect()
        })
    }

    /// Files of `names`, each for a call of its own.
    fn for_calls(dir: &Path, names: &[&str]) -> Vec<(WrittenImport, Job)> {
        let file = |name: &&str| (written(dir, name), Job::untracked());
        names.iter().map(file).collect()
    }

    #[test]
    fn calls_that_wait_together_go_in_as_one_group_each_with_its_own_path() {
        let (_tmp, root, dir) = open_notes();
        let before = fs_tree_revision(&root, "notes").unwrap();
        let files = for_calls(&dir, &["a.txt", "b.txt", "a.txt", "a.txt"]);
        let mut paths = Vec::new();
        for answer in answers(&dir, &CallLine::default(), files, || {}) {
            let (path, revision) = answer.unwrap();
            assert_eq!(revision, before + 1, "one group, one change of the tree");
            paths.push(path);
        }
        assert_eq!(paths[1], "b.txt");
        paths.sort();
        assert_eq!(paths, ["a.txt", "a_2.txt", "a_3.txt", "b.txt"]);
        assert_eq!(open_vault_files(&root, "notes"), paths);
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_failed_group_answers_every_call_that_waits() {
        let (_tmp, root, dir) = open_notes();
        let before = blobs(&dir);
        let line = CallLine::default();
        let files = for_calls(&dir, &["a.txt", "b.txt", "c.txt"]);
        let failed = answers(&dir, &line, files, || {
            crate::paths::fail_file_flushes(1);
            line.confirm_waiting(&dir);
        });
        assert_eq!(failed.len(), 3);
        for answer in failed {
            assert!(matches!(answer, Err(UprivError::Io(_))), "{answer:?}");
        }
        assert!(open_vault_files(&root, "notes").is_empty());
        assert_eq!(blobs(&dir), before);
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_group_goes_on_while_one_of_its_calls_does() {
        let (_tmp, root, dir) = open_notes();
        let stopped = || Job::stopped_by(Arc::new(AtomicBool::new(true)));
        let line = CallLine::default();

        let files = vec![
            (written(&dir, "a.txt"), stopped()),
            (written(&dir, "b.txt"), stopped()),
        ];
        for answer in answers(&dir, &line, files, || {}) {
            assert!(matches!(answer, Err(UprivError::JobStopped)), "{answer:?}");
        }
        assert!(open_vault_files(&root, "notes").is_empty());

        let files = vec![
            (written(&dir, "a.txt"), stopped()),
            (written(&dir, "b.txt"), Job::untracked()),
        ];
        for answer in answers(&dir, &line, files, || {}) {
            answer.unwrap();
        }
        assert_eq!(open_vault_files(&root, "notes"), ["a.txt", "b.txt"]);
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_vault_closed_under_the_calls_answers_them_all() {
        let (_tmp, root, dir) = open_notes();
        let files = for_calls(&dir, &["a.txt", "b.txt"]);
        let line = CallLine::default();
        let closed = answers(&dir, &line, files, || {
            close_vault(&root, "notes").unwrap();
        });
        assert_eq!(closed.len(), 2);
        for answer in closed {
            assert!(
                matches!(answer, Err(UprivError::VaultNotOpen(_))),
                "{answer:?}"
            );
        }
    }

    #[test]
    fn a_call_whose_file_a_panic_took_is_answered() {
        let (_tmp, root, dir) = open_notes();
        let line = CallLine::default();
        let files = for_calls(&dir, &["a.txt"]);
        // What unwinding drops: the group, with the way to answer its calls.
        let lost = answers(&dir, &line, files, || lock_table(&line.waiting).clear());
        assert!(matches!(lost[0], Err(UprivError::Io(_))), "{lost:?}");
        close_vault(&root, "notes").unwrap();
    }
}
