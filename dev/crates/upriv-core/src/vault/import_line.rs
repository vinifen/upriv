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
//! share its line ([`CallLine`]): one of those that wait confirms for them
//! all. A batch sends its next files once their calls are answered, so right
//! after a group the next one waits for them ([`Expected`]). A lone file waits
//! for nothing.

use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, Sender, TryRecvError};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use crate::error::{Result, UprivError};
use crate::paths::DataFolder;
use crate::session::{lock_table, Job, STOP_POLL};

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

/// How long a group waits for more files at most. A group costs the drive
/// about the same however many files it has, so many small groups take longer
/// than a few full ones.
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
    /// it in the line for its group ([`Self::write_blob`], [`Self::push`]).
    pub(super) fn write(
        &self,
        logical: &str,
        reader: &mut (impl io::Read + ?Sized),
        size_hint: u64,
    ) -> Result<()> {
        self.push(self.write_blob(logical, reader, size_hint)?)
    }

    /// Write the file at `logical`, whose folder the import made, into a blob
    /// of its own. `size_hint` is the size its source tells
    /// ([`write_import`]).
    pub(super) fn write_blob(
        &self,
        logical: &str,
        reader: &mut (impl io::Read + ?Sized),
        size_hint: u64,
    ) -> Result<WrittenImport> {
        let (parent, name) = logical.rsplit_once('/').unwrap_or(("", logical));
        let dir = &self.vault_dir;
        write_import(dir, parent, name, reader, size_hint, UprivError::from)
    }

    /// Leave `file` in the line for its group. Waits while the line is full.
    /// Once nothing confirms any more this answers `JobStopped`, whatever
    /// ended that, which is what [`confirm_in_groups`] answers.
    pub(super) fn push(&self, file: WrittenImport) -> Result<()> {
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
    /// waits, counting in `taken` each file the vault took. Ends early at the
    /// stop of `job`, and at the first failure.
    fn confirm_groups(&self, job: &Job, taken: &mut Taken) -> Result<()> {
        while let Some(group) = self.next_group() {
            let changed: Vec<bool> = group.iter().map(|file| file.changed).collect();
            let group = confirm_imports(&self.vault_dir, group, &|| job.ensure_running())?;
            let mut refused = Ok(());
            for (file, changed) in group.files.into_iter().zip(changed) {
                match file {
                    Ok(_) => {
                        taken.files += 1;
                        taken.changed += usize::from(changed);
                    }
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

/// Changes the state of a line when dropped and tells those that wait for it,
/// so nobody waits for one that ended, after a panic too.
struct AtEnd<'l, S>(&'l Mutex<S>, &'l Condvar, fn(&mut S));

impl<S> Drop for AtEnd<'_, S> {
    fn drop(&mut self) {
        self.2(&mut lock_table(self.0));
        self.1.notify_all();
    }
}

/// The files of an import the vault took.
#[derive(Debug, Clone, Copy, Default)]
pub(super) struct Taken {
    pub(super) files: usize,
    /// Those whose source another program wrote to while it was read
    /// ([`WrittenImport::changed`]).
    pub(super) changed: usize,
}

/// How an import that writes all of its files went.
pub(super) struct ConfirmedImport {
    pub(super) taken: Taken,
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
                let _closed = AtEnd(&line.state, &line.changed, |state| state.closed = true);
                let mut taken = Taken::default();
                let end = line.confirm_groups(job, &mut taken);
                (taken, job.import_write(end))
            })?;
        let written = {
            let _written = AtEnd(&line.state, &line.changed, |state| state.written = true);
            write(line)
        };
        let (taken, confirmed) = confirm
            .join()
            .unwrap_or_else(|panic| std::panic::resume_unwind(panic));
        Ok(ConfirmedImport {
            taken,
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
/// own. Each call leaves its file. While no other call confirms, one of those
/// that wait takes everything that waits as a group, its own file too, and
/// answers each of its calls, which go on at once.
#[derive(Default)]
pub(crate) struct CallLine {
    state: Mutex<CallLineState>,
    /// Tells that a file joined the line.
    joined: Condvar,
    /// Tells that a group ended.
    ended: Condvar,
}

#[derive(Default)]
struct CallLineState {
    waiting: Vec<(WrittenImport, WaitingCall)>,
    /// One of the calls gathers a group or confirms it.
    confirming: bool,
    /// What the group before tells the next one to wait for.
    expected: Option<Expected>,
}

/// The files a group waits for: as many as were in the line when the one
/// before it ended.
struct Expected {
    /// That group's own files, and those that joined the line meanwhile.
    files: usize,
    /// As long after that group as it took, which is what one more costs, or
    /// [`GATHER`] when it took longer.
    until: Instant,
}

struct WaitingCall {
    /// The stop of the call's job.
    stop: Arc<AtomicBool>,
    /// Takes the path the file took and the tree revision.
    answer: Sender<Result<(String, u64)>>,
}

impl WaitingCall {
    fn is_stopped(&self) -> bool {
        self.stop.load(Ordering::Relaxed)
    }
}

impl CallLineState {
    /// How much longer the next group may wait for more files. `None` once
    /// nothing is left to wait for, or every call in it is stopped.
    fn gathers(&self) -> Option<Duration> {
        let expected = self.expected.as_ref()?;
        let left = expected.until.checked_duration_since(Instant::now())?;
        let goes_on = self.waiting.iter().any(|(_, call)| !call.is_stopped());
        (goes_on && self.waiting.len() < expected.files).then_some(left)
    }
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
        let mut state = lock_table(&self.state);
        state.waiting.push((file, WaitingCall { stop, answer }));
        self.joined.notify_one();
        loop {
            match answered.try_recv() {
                Ok(answer) => return answer,
                Err(TryRecvError::Empty) => {}
                // The call that took the file ended in a panic.
                Err(lost) => return Err(io::Error::other(lost).into()),
            }
            state = if state.confirming {
                let ended = self.ended.wait(state);
                ended.unwrap_or_else(PoisonError::into_inner)
            } else {
                self.confirm_group(vault_dir, state);
                lock_table(&self.state)
            };
        }
    }

    /// Wait for the files the next group expects, then confirm all that wait
    /// as one group and answer their calls.
    fn confirm_group(&self, vault_dir: &Path, mut state: MutexGuard<'_, CallLineState>) {
        state.confirming = true;
        while let Some(left) = state.gathers() {
            let waited = self.joined.wait_timeout(state, left.min(STOP_POLL));
            state = waited.unwrap_or_else(PoisonError::into_inner).0;
        }
        let group = std::mem::take(&mut state.waiting);
        drop(state);

        let _ended = AtEnd(&self.state, &self.ended, |state| state.confirming = false);
        let (files, began) = (group.len(), Instant::now());
        confirm_calls(vault_dir, group);
        let took = began.elapsed().min(GATHER);
        let mut state = lock_table(&self.state);
        state.expected = Some(Expected {
            files: files + state.waiting.len(),
            until: Instant::now() + took,
        });
    }
}

/// Confirm the files of `group` and answer the call of each. The group goes on
/// while one of its calls does.
fn confirm_calls(vault_dir: &Path, group: Vec<(WrittenImport, WaitingCall)>) {
    let (files, calls): (Vec<_>, Vec<_>) = group.into_iter().unzip();
    let go_on = || {
        if calls.iter().all(WaitingCall::is_stopped) {
            return Err(UprivError::JobStopped);
        }
        Ok(())
    };
    let answers: Vec<_> = match confirm_imports(vault_dir, files, &go_on) {
        // A seal that failed leaves the files staged for the batch's timer,
        // which tries again and logs.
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

/// `error`, which ended a whole group, for one of its calls: with the
/// system's code, which tells a full disk.
fn same_failure(error: &UprivError) -> UprivError {
    match error {
        UprivError::JobStopped => UprivError::JobStopped,
        UprivError::VaultNotOpen(vault) => UprivError::VaultNotOpen(vault.clone()),
        UprivError::VaultDriveLost => UprivError::VaultDriveLost,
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

    use super::*;
    use crate::session::{stop_job, with_open_session};
    use crate::test_support::{
        data_folder_with, open_vault_files, quiet_settings, test_job_id, wait_for_files, FAST_KDF,
    };
    use crate::vault::fs::{fs_read_file, fs_tree_revision};
    use crate::vault::{close_vault, create_vault, open_vault};

    const PW: &[u8] = b"pass-word-ok";
    /// Longer than any wait of these tests takes.
    const LONG: Duration = Duration::from_secs(30);

    /// A data folder with the open vault `notes`, and that vault's folder.
    fn open_notes() -> (tempfile::TempDir, DataFolder, PathBuf) {
        let (tmp, root) = data_folder_with(&[]);
        create_vault(&root, quiet_settings("notes", "Notes"), PW, FAST_KDF).unwrap();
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
        assert_eq!(copied.taken.files, names.len());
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
        assert_eq!(copied.taken.files, 1);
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
        assert_eq!(copied.taken.files, 2);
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
        let mut taken = Taken::default();
        let end = line.confirm_groups(&Job::untracked(), &mut taken);
        assert!(matches!(end, Err(UprivError::Io(_))), "{end:?}");
        assert_eq!(taken.files, 0);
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
                .wait_timeout_while(state, LONG, |state| !state.closed)
                .unwrap();
            assert!(!waited.timed_out(), "the import goes on");
            drop(state);
            std::fs::rename(&away, &data).unwrap();
            stop_job(&job_id)?;
            write(line, "b.txt")
        })
        .unwrap();
        assert!(matches!(copied.end, Err(UprivError::Io(_))));
        assert_eq!(copied.taken.files, 0);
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
            let _closed = AtEnd(&line.state, &line.changed, |state| state.closed = true);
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

    fn wait_until(ready: impl Fn() -> bool) {
        let began = Instant::now();
        while !ready() {
            assert!(began.elapsed() < LONG, "it never came");
            std::thread::sleep(Duration::from_millis(1));
        }
    }

    /// Has the next group of `line` wait for `files`, as one that just ended
    /// does.
    fn expect(line: &CallLine, files: usize) {
        let until = Instant::now() + LONG;
        lock_table(&line.state).expected = Some(Expected { files, until });
    }

    /// How many files the group that ended last has the next one wait for.
    fn expected(line: &CallLine) -> usize {
        lock_table(&line.state).expected.as_ref().unwrap().files
    }

    /// Keeps the calls of `line` waiting, as one that confirms a group does,
    /// until it is dropped.
    fn confirming(line: &CallLine) -> AtEnd<'_, CallLineState> {
        lock_table(&line.state).confirming = true;
        AtEnd(&line.state, &line.ended, |state| state.confirming = false)
    }

    /// What `line` answers the calls that bring `files`, which all wait while
    /// `meanwhile` runs.
    fn answers(
        dir: &Path,
        line: &CallLine,
        files: Vec<(WrittenImport, Job)>,
        meanwhile: impl FnOnce(),
    ) -> Vec<Result<(String, u64)>> {
        std::thread::scope(|scope| {
            let another = confirming(line);
            let calls: Vec<_> = files
                .into_iter()
                .map(|(file, job)| scope.spawn(move || line.confirm(dir, file, &job)))
                .collect();
            wait_until(|| lock_table(&line.state).waiting.len() == calls.len());
            meanwhile();
            drop(another);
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
    fn a_group_waits_for_the_files_it_expects_and_no_longer_than_the_last_one_took() {
        let (_tmp, root, dir) = open_notes();
        let before = fs_tree_revision(&root, "notes").unwrap();
        let line = CallLine::default();
        let bring = |name| {
            let file = written(&dir, name);
            line.confirm(&dir, file, &Job::untracked()).unwrap().1
        };
        expect(&line, 2);
        std::thread::scope(|scope| {
            let first = scope.spawn(|| bring("a.txt"));
            std::thread::sleep(Duration::from_millis(50));
            assert!(!first.is_finished(), "another file is on its way");
            assert_eq!(bring("b.txt"), before + 1);
            assert_eq!(first.join().unwrap(), before + 1, "one group");
        });
        assert_eq!(expected(&line), 2);

        // Nothing comes with this one, so the next expects no other.
        assert_eq!(bring("c.txt"), before + 2);
        assert_eq!(expected(&line), 1);
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_stop_ends_the_wait_for_more_files() {
        let (_tmp, root, dir) = open_notes();
        let line = CallLine::default();
        let file = written(&dir, "a.txt");
        let stop = Arc::new(AtomicBool::new(false));
        let job = Job::stopped_by(Arc::clone(&stop));
        let began = Instant::now();
        expect(&line, 2);
        let stopped = std::thread::scope(|scope| {
            let call = scope.spawn(|| line.confirm(&dir, file, &job));
            wait_until(|| lock_table(&line.state).confirming);
            stop.store(true, Ordering::Relaxed);
            call.join().unwrap()
        });
        assert!(began.elapsed() < LONG);
        assert!(
            matches!(stopped, Err(UprivError::JobStopped)),
            "{stopped:?}"
        );
        assert!(open_vault_files(&root, "notes").is_empty());
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_file_that_joins_the_line_during_a_group_counts_for_the_next_one() {
        let (_tmp, root, dir) = open_notes();
        let line = CallLine::default();
        let (answer, answered) = channel();
        let [first, second] = ["a.txt", "b.txt"].map(|name| {
            let (stop, answer) = (Arc::default(), answer.clone());
            (written(&dir, name), WaitingCall { stop, answer })
        });
        lock_table(&line.state).waiting.push(first);
        std::thread::scope(|scope| {
            // A group names its files once the session is free.
            let group = with_open_session(&dir, |_| {
                let group = scope.spawn(|| line.confirm_group(&dir, lock_table(&line.state)));
                wait_until(|| lock_table(&line.state).waiting.is_empty());
                lock_table(&line.state).waiting.push(second);
                Ok(group)
            });
            group.unwrap().join().unwrap();
        });
        assert_eq!(answered.try_recv().unwrap().unwrap().0, "a.txt");
        assert_eq!(expected(&line), 2);
        assert_eq!(open_vault_files(&root, "notes"), ["a.txt"]);
        drop(line);
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn a_call_goes_on_with_its_answer_while_another_group_is_confirmed() {
        let (_tmp, root, dir) = open_notes();
        let line = CallLine::default();
        let file = written(&dir, "a.txt");
        std::thread::scope(|scope| {
            let another = confirming(&line);
            let call = scope.spawn(|| line.confirm(&dir, file, &Job::untracked()));
            wait_until(|| !lock_table(&line.state).waiting.is_empty());
            let group = std::mem::take(&mut lock_table(&line.state).waiting);
            confirm_calls(&dir, group);
            line.ended.notify_all();
            wait_until(|| call.is_finished());
            drop(another);
            assert_eq!(call.join().unwrap().unwrap().0, "a.txt");
        });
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
            line.confirm_group(&dir, lock_table(&line.state));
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
        let lost = answers(&dir, &line, files, || {
            lock_table(&line.state).waiting.clear();
        });
        assert!(matches!(lost[0], Err(UprivError::Io(_))), "{lost:?}");
        close_vault(&root, "notes").unwrap();
    }
}
