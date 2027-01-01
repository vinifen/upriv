//! Long work a person can stop: opening, creating, importing, the password and
//! Unlock effort change, the pass that brings every blob in line after an open,
//! the rebuild, exports, backups, file imports, the file manager's deletes,
//! the copy of a data folder, the removal of a leftover folder, and the
//! delete of a vault or of its backups.
//!
//! The UI names each job with an id it sends with the request, then asks
//! `job_status` and `job_stop` by that id. A stop can arrive while the
//! request still waits for its lane; it is kept, and the job ends as soon as
//! it starts. A job in its last step ([`Job::final_step`]) refuses a stop, so
//! that step always finishes. Every job logs when it starts and how it ended,
//! with no path and no name.

use std::collections::{HashMap, VecDeque};
use std::io::{Read, Seek, SeekFrom, Write};
use std::panic::AssertUnwindSafe;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};
use std::sync::{Arc, LazyLock, Mutex, OnceLock};
use std::time::{Duration, Instant};

use crate::error::{Result, UprivError};
use crate::failure::{classify_write_failure, WriteFailureClass};
use crate::logging::{log_event, LogLevel};

/// How often a wait that a stop does not wake looks for one.
pub(crate) const STOP_POLL: Duration = Duration::from_millis(100);
/// Longest job id, in bytes. The UI's ids are far shorter.
const JOB_ID_MAX_BYTES: usize = 64;
/// Stops kept for jobs that have not started. A stop for a job that already
/// ended is never claimed, so the oldest ones are dropped.
const EARLY_STOPS_KEPT: usize = 64;

/// What a job does, as the log names it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum JobKind {
    /// Unlock a vault. A stop discards the unlock.
    VaultOpen,
    /// A new empty vault.
    VaultCreate,
    /// A new vault from a zip, a `.7z`, files, or a backup.
    VaultImport,
    /// What was chosen, read before an import: the password test of a `.7z`,
    /// or the look into a folder.
    ImportProbe,
    /// One file streamed into an open vault.
    FileImport,
    /// A delete from an open vault's file manager, of files and folders or
    /// of Unclaimed data for good. The delete itself is sealed first; a stop
    /// ends its overwrite, and what that had not reached is removed as it is.
    FileDelete,
    ExternalOverwrite,
    /// The password change of a closed vault: a new key, every file rewritten.
    PasswordChange,
    /// The files an unfinished password change left on earlier keys, rewritten.
    PasswordChangeFinish,
    /// The Unlock effort change of a closed vault.
    KdfChange,
    /// The Storage change of a closed vault: its storage value sealed in the
    /// index, then copied into `vault_settings.toml`.
    StorageChange,
    /// The pass after an open that brings every blob in line with the vault:
    /// its key copy the header's, its size rounded or not as the vault says.
    BlobsUpdate,
    /// A closed vault's header and tree, built again from its blobs.
    Rebuild,
    /// The delete of a vault, with the mode the person chose.
    VaultDelete,
    /// The delete of a closed vault's backups, by its Overwriting setting.
    BackupDelete,
    VaultExport,
    BackupWrite,
    BackupMove,
    /// The backup folders of a renamed vault that waited for its new name.
    BackupFollowRename,
    BackupExport,
    DataFolderExport,
    /// The delete of a whole data folder, with the mode the person chose.
    DataFolderDelete,
    /// The wipe of a leftover plain-text folder.
    PlainLeftoverRemove,
    /// An open encrypted vault's unlocked folder, mounted after the open.
    UnlockedFolderAttach,
    /// The search for a data folder that answers, after the one to open did
    /// not at launch.
    DataFolderSearch,
}

impl JobKind {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::VaultOpen => "vault_open",
            Self::VaultCreate => "vault_create",
            Self::VaultImport => "vault_import",
            Self::ImportProbe => "import_probe",
            Self::FileImport => "file_import",
            Self::ExternalOverwrite => "external_overwrite",
            Self::FileDelete => "file_delete",
            Self::PasswordChange => "password_change",
            Self::PasswordChangeFinish => "password_change_finish",
            Self::KdfChange => "kdf_change",
            Self::StorageChange => "storage_change",
            Self::BlobsUpdate => "blobs_update",
            Self::Rebuild => "rebuild",
            Self::VaultDelete => "vault_delete",
            Self::BackupDelete => "backup_delete",
            Self::VaultExport => "vault_export",
            Self::BackupWrite => "backup_write",
            Self::BackupMove => "backup_move",
            Self::BackupFollowRename => "backup_follow_rename",
            Self::BackupExport => "backup_export",
            Self::DataFolderExport => "data_folder_export",
            Self::DataFolderDelete => "data_folder_delete",
            Self::PlainLeftoverRemove => "plain_leftover_remove",
            Self::UnlockedFolderAttach => "unlocked_folder_attach",
            Self::DataFolderSearch => "data_folder_search",
        }
    }
}

/// How far a running job got.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct JobStatus {
    pub files_done: u64,
    pub bytes_done: u64,
    /// Zero until the job has measured its work. A file that grows while it is
    /// read can push the bytes done past it; [`job_status`] caps that.
    pub bytes_total: u64,
    /// False once the job is in its last step: a stop is refused from then on.
    pub stoppable: bool,
    /// What a job made of steps is doing now; `None` for one that has none.
    pub step: Option<JobStep>,
}

/// The step a job made of several is in, for its window to name.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JobStep {
    Unlocking,
    BackingUp,
    /// The key a change locks the vault's keys with, derived at the unlock
    /// effort they will have: the new password's, or the new effort's. As
    /// long as an unlock at that effort.
    ApplyingEffort,
    /// Files rewritten onto a new key.
    RewritingFiles,
    /// The header written.
    Finishing,
    /// Each blob's key copy made the header's ([`crate::store::pass_one`]).
    UpdatingKeyCopies,
    /// Each blob padded, or its filler taken out, as the vault's Hide file
    /// sizes setting says.
    UpdatingSizes,
    /// Each file whose blob changed on the disk outside Upriv read through,
    /// so a part that no longer opens marks it.
    CheckingFiles,
    /// A delete overwrites what lets a password open the files (`keys`).
    OverwritingKeys,
    /// A delete overwrites every byte of the files (`all`).
    OverwritingAll,
    /// A delete removes files with no overwrite: `none`, or after Delete now.
    Removing,
    /// The import that made a new vault fills it: the create is done.
    Importing,
}

impl JobStep {
    const ALL: [Self; 12] = [
        Self::Unlocking,
        Self::BackingUp,
        Self::ApplyingEffort,
        Self::RewritingFiles,
        Self::Finishing,
        Self::UpdatingKeyCopies,
        Self::UpdatingSizes,
        Self::CheckingFiles,
        Self::OverwritingKeys,
        Self::OverwritingAll,
        Self::Removing,
        Self::Importing,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Unlocking => "unlocking",
            Self::BackingUp => "backing_up",
            Self::ApplyingEffort => "applying_effort",
            Self::RewritingFiles => "rewriting_files",
            Self::Finishing => "finishing",
            Self::UpdatingKeyCopies => "updating_key_copies",
            Self::UpdatingSizes => "updating_sizes",
            Self::CheckingFiles => "checking_files",
            Self::OverwritingKeys => "overwriting_keys",
            Self::OverwritingAll => "overwriting_all",
            Self::Removing => "removing",
            Self::Importing => "importing",
        }
    }

    /// Its slot in [`JobState::step`]: one more than its place, 0 for none.
    fn slot(self) -> u8 {
        Self::ALL
            .iter()
            .position(|step| *step == self)
            .map_or(0, |at| at as u8 + 1)
    }

    fn of_slot(slot: u8) -> Option<Self> {
        Self::ALL.get(usize::from(slot.checked_sub(1)?)).copied()
    }
}

/// What a stop did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JobStop {
    /// The job was running and ends at its next step.
    Stopping,
    /// No job runs under that id yet. The stop is kept, and the job ends as
    /// soon as it starts.
    Kept,
}

#[derive(Debug)]
struct JobState {
    files_done: AtomicU64,
    bytes_done: AtomicU64,
    bytes_total: AtomicU64,
    stop: Arc<AtomicBool>,
    /// Cleared by [`Job::final_step`], under the registry lock, so a stop and
    /// the last step never cross.
    stoppable: AtomicBool,
    /// [`JobStep::slot`] of the step it is in; 0 for none.
    step: AtomicU8,
    /// The job writes the backup before its change now ([`Job::backup_step`]).
    backup_open: AtomicBool,
    /// [`skip_job_backup`] stopped that backup: it ends, and the job goes on.
    backup_skip: AtomicBool,
    /// Held while the backup step opens or ends, and while a stop of it is
    /// asked ([`JobState::stop_backup`]), so a stop is either seen by the step
    /// or refused.
    backup_gate: Mutex<()>,
    /// Delete now ([`hurry_job`]): the job removes what it has not
    /// overwritten yet, with no overwrite.
    hurry: AtomicBool,
    /// The vault folder whose close this job follows
    /// ([`Job::follow_close_of`]).
    close_of: OnceLock<PathBuf>,
    /// The person's stop ended the job, which answers with what it kept
    /// ([`Job::end_as_stopped`]).
    ends_as_stopped: AtomicBool,
    /// A write into the vault the job imports into failed
    /// ([`Job::import_write`]): a stop never answers for that failure.
    import_write_failed: AtomicBool,
    /// What this job does, when listed through [`Job::run`].
    kind: Option<JobKind>,
    /// The vault folder id this job works on, when it works on one.
    vault_id: Option<String>,
}

impl JobState {
    fn new(stop: Arc<AtomicBool>, kind: Option<JobKind>, vault_id: Option<String>) -> Self {
        Self {
            files_done: AtomicU64::new(0),
            bytes_done: AtomicU64::new(0),
            bytes_total: AtomicU64::new(0),
            stop,
            stoppable: AtomicBool::new(true),
            step: AtomicU8::new(0),
            backup_open: AtomicBool::new(false),
            backup_skip: AtomicBool::new(false),
            backup_gate: Mutex::new(()),
            hurry: AtomicBool::new(false),
            close_of: OnceLock::new(),
            ends_as_stopped: AtomicBool::new(false),
            import_write_failed: AtomicBool::new(false),
            kind,
            vault_id,
        }
    }

    /// Stop the backup this job writes now, and only it: `false` when none is
    /// being written (not yet, or no longer), so a stop that comes as the
    /// backup ends is refused rather than taken and then ignored.
    fn stop_backup(&self) -> bool {
        let _gate = super::lock_table(&self.backup_gate);
        if !self.backup_open.load(Ordering::Relaxed) {
            return false;
        }
        self.backup_skip.store(true, Ordering::Relaxed);
        true
    }
}

#[derive(Default)]
struct Jobs {
    running: HashMap<String, Arc<JobState>>,
    stopped_early: VecDeque<String>,
    /// Upriv is quitting: every job that starts from now on is stopped.
    quitting: bool,
}

type Registry = &'static Mutex<Jobs>;

static JOBS: LazyLock<Mutex<Jobs>> = LazyLock::new(|| Mutex::new(Jobs::default()));

fn lock(registry: Registry) -> std::sync::MutexGuard<'static, Jobs> {
    super::lock_table(registry)
}

/// Letters, digits, `-`, and `_`, so an id never carries a path or a name.
fn is_valid_job_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= JOB_ID_MAX_BYTES
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// One job in flight. Its id is free again once this is dropped.
pub(crate) struct Job {
    listed: Option<(Registry, String)>,
    state: Arc<JobState>,
}

impl Job {
    /// Run `work` as the job `id`. Refused with [`UprivError::JobStopped`]
    /// when the job was stopped before it started, or Upriv is quitting. A
    /// failure after a stop reads as the stop, unless a write into the vault
    /// the job imports into failed ([`Job::settle`]). `vault_id` goes to the
    /// log when it is a vault folder id.
    pub(crate) fn run<T>(
        id: &str,
        kind: JobKind,
        vault_id: Option<&str>,
        work: impl FnOnce(&Job) -> Result<T>,
    ) -> Result<T> {
        Self::run_in(&JOBS, id, kind, vault_id, work)
    }

    fn run_in<T>(
        registry: Registry,
        id: &str,
        kind: JobKind,
        vault_id: Option<&str>,
        work: impl FnOnce(&Job) -> Result<T>,
    ) -> Result<T> {
        let vault_id = vault_id.filter(|id| crate::paths::vault_id_is_valid(id));
        let job = Self::start_tagged_in(registry, id, Some(kind), vault_id)?;
        log_started(kind, vault_id);
        let started = Instant::now();
        // A panic still ends the job in the log, with where it happened; the
        // caller of the request turns it into an error.
        let worked = std::panic::catch_unwind(AssertUnwindSafe(|| work(&job)));
        let result = match worked {
            Ok(result) => job.settle(result),
            Err(payload) => {
                log_panicked(kind, vault_id, started);
                std::panic::resume_unwind(payload)
            }
        };
        let ends_as_stopped = job.state.ends_as_stopped.load(Ordering::Relaxed);
        log_ended(kind, vault_id, &result, ends_as_stopped, started);
        result
    }

    /// A job a test drives by hand, listed under `id` like a real one.
    #[cfg(test)]
    pub(crate) fn start(id: &str) -> Result<Self> {
        Self::start_in(&JOBS, id)
    }

    #[cfg(test)]
    fn start_in(registry: Registry, id: &str) -> Result<Self> {
        Self::start_tagged_in(registry, id, None, None)
    }

    fn start_tagged_in(
        registry: Registry,
        id: &str,
        kind: Option<JobKind>,
        vault_id: Option<&str>,
    ) -> Result<Self> {
        if !is_valid_job_id(id) {
            return Err(UprivError::JobIdInvalid);
        }
        let mut jobs = lock(registry);
        if jobs.quitting {
            return Err(UprivError::JobStopped);
        }
        if let Some(at) = jobs.stopped_early.iter().position(|early| early == id) {
            jobs.stopped_early.remove(at);
            return Err(UprivError::JobStopped);
        }
        if jobs.running.contains_key(id) {
            return Err(UprivError::JobIdInvalid);
        }
        let state = Arc::new(JobState::new(
            Arc::default(),
            kind,
            vault_id.map(str::to_string),
        ));
        jobs.running.insert(id.to_string(), Arc::clone(&state));
        Ok(Self {
            listed: Some((registry, id.to_string())),
            state,
        })
    }

    /// True when the job `id`, not started yet, will be refused once it
    /// starts: its id is malformed, a stop for it is kept, or Upriv is
    /// quitting. Work that waits before its job starts, such as an open behind
    /// the core of an app that went away, ends the wait on this; the job then
    /// refuses to start.
    pub(crate) fn refused_before_start(id: &str) -> bool {
        Self::refused_before_start_in(&JOBS, id)
    }

    fn refused_before_start_in(registry: Registry, id: &str) -> bool {
        if !is_valid_job_id(id) {
            return true;
        }
        let jobs = lock(registry);
        jobs.quitting || jobs.stopped_early.iter().any(|early| early == id)
    }

    /// Work nobody watches or stops: an open with no job id, the delete of a
    /// vault an import could not finish, the move back of a data folder.
    pub(crate) fn untracked() -> Self {
        Self {
            listed: None,
            state: Arc::new(JobState::new(Arc::default(), None, None)),
        }
    }

    /// Work nobody watches that stops once `stop` is set: the backup a close
    /// writes, which Close now ends.
    pub(crate) fn stopped_by(stop: Arc<AtomicBool>) -> Self {
        Self {
            listed: None,
            state: Arc::new(JobState::new(stop, None, None)),
        }
    }

    /// A way to read how far this job got from another thread, for work
    /// nobody can name by an id: a close's backup.
    pub(crate) fn watch(&self) -> JobWatch {
        JobWatch(Arc::clone(&self.state))
    }

    /// The id this job is listed under; empty for work nobody can name.
    pub(crate) fn id(&self) -> &str {
        self.listed.as_ref().map_or("", |(_, id)| id.as_str())
    }

    pub(crate) fn set_total(&self, bytes: u64) {
        self.state.bytes_total.store(bytes, Ordering::Relaxed);
    }

    pub(crate) fn advance(&self, bytes: u64) {
        self.state.bytes_done.fetch_add(bytes, Ordering::Relaxed);
    }

    /// The job is in `step` now, still counting the work it measured before:
    /// a delete whose next file is in another mode, or goes on with Delete
    /// now.
    pub(crate) fn set_step(&self, step: JobStep) {
        self.state.step.store(step.slot(), Ordering::Relaxed);
    }

    /// The job enters `step`, whose work counts from zero up to `total`
    /// bytes; 0 for a step with no measure, whose bar has no end.
    pub(crate) fn begin(&self, step: JobStep, total: u64) {
        self.state.bytes_done.store(0, Ordering::Relaxed);
        self.state.bytes_total.store(total, Ordering::Relaxed);
        self.set_step(step);
    }

    pub(crate) fn file_done(&self) {
        self.state.files_done.fetch_add(1, Ordering::Relaxed);
    }

    pub(crate) fn is_stopped(&self) -> bool {
        self.state.stop.load(Ordering::Relaxed)
    }

    /// Delete now was asked ([`hurry_job`], or [`Job::hurry`]), or a close of
    /// the vault this job follows was told to hurry ([`Job::follow_close_of`]):
    /// what the job has not overwritten yet goes with no overwrite.
    pub(crate) fn hurried(&self) -> bool {
        if self.state.hurry.load(Ordering::Relaxed) {
            return true;
        }
        let hurried = self
            .state
            .close_of
            .get()
            .is_some_and(|vault_dir| super::is_close_hurried_at(vault_dir));
        if hurried {
            self.state.hurry.store(true, Ordering::Relaxed);
        }
        hurried
    }

    /// Follow the close of the vault at `vault_dir`: once a close of it is
    /// told to finish the Close now way, this job is hurried too. For work an
    /// open vault runs that its close waits for, such as the take-out of a
    /// delete.
    pub(crate) fn follow_close_of(&self, vault_dir: &Path) {
        let _ = self.state.close_of.set(vault_dir.to_path_buf());
    }

    /// Delete now from the start: a delete the person asks to finish that
    /// way.
    pub(crate) fn hurry(&self) {
        self.state.hurry.store(true, Ordering::Relaxed);
    }

    /// Run `write`, the backup this job writes before its change, which the
    /// person may stop alone ([`skip_job_backup`]) while the job goes on.
    /// Answers what `write` returned, and whether that stop came: its reads
    /// and writes fail from then on, as a job's do after a stop, but the job
    /// itself is not stopped. The step opens and ends under its gate, so a
    /// stop that comes as it ends is either seen here or refused.
    pub(crate) fn backup_step<T>(&self, write: impl FnOnce() -> T) -> (T, bool) {
        {
            let _gate = super::lock_table(&self.state.backup_gate);
            self.state.backup_open.store(true, Ordering::Relaxed);
        }
        let written = write();
        let _gate = super::lock_table(&self.state.backup_gate);
        self.state.backup_open.store(false, Ordering::Relaxed);
        (
            written,
            self.state.backup_skip.swap(false, Ordering::Relaxed),
        )
    }

    /// The person's stop of the backup alone, as [`skip_job_backup`] asks it
    /// while the backup runs; a test asks it first, so the backup meets it at
    /// its first read or write.
    #[cfg(test)]
    pub(crate) fn stop_backup_alone(&self) {
        self.state.backup_skip.store(true, Ordering::Relaxed);
    }

    /// The person's stop ended this job, which keeps what it did and answers
    /// with it (an import that keeps the files that got in): its end is logged
    /// as stopped, not done.
    pub(crate) fn end_as_stopped(&self) {
        self.state.ends_as_stopped.store(true, Ordering::Relaxed);
    }

    /// The person's stop ended this job ([`Job::end_as_stopped`]), which
    /// answers so.
    pub(crate) fn ends_as_stopped(&self) -> bool {
        self.state.ends_as_stopped.load(Ordering::Relaxed)
    }

    pub(crate) fn backup_skipped(&self) -> bool {
        self.state.backup_skip.load(Ordering::Relaxed)
    }

    /// The job is stopped, or the backup it writes now was ([`Job::backup_step`]).
    pub(crate) fn halted(&self) -> bool {
        self.is_stopped()
            || (self.state.backup_open.load(Ordering::Relaxed)
                && self.state.backup_skip.load(Ordering::Relaxed))
    }

    /// The flag a stop sets, for work that checks one flag of its own: the
    /// pass that fills a plain-text folder on open.
    pub(crate) fn stop_flag(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.state.stop)
    }

    /// A checkpoint between steps: fails once a stop was asked for.
    pub(crate) fn ensure_running(&self) -> Result<()> {
        if self.halted() {
            return Err(UprivError::JobStopped);
        }
        Ok(())
    }

    /// Enter the last step, which must finish once it begins: from here a
    /// stop is refused ([`UprivError::JobNotStoppable`]). Fails with
    /// [`UprivError::JobStopped`] when a stop already arrived, so the step
    /// never begins half stopped.
    pub(crate) fn final_step(&self) -> Result<()> {
        let Some((registry, _)) = &self.listed else {
            return self.ensure_running();
        };
        let _jobs = lock(registry);
        self.ensure_running()?;
        self.state.stoppable.store(false, Ordering::Relaxed);
        Ok(())
    }

    /// The work begins again from nothing: a backup that failed in its chosen
    /// folder written to the data folder, or the pass that follows a header
    /// commit. Its bytes count from zero and a stop is taken again.
    pub(crate) fn start_over(&self) {
        self.state.bytes_done.store(0, Ordering::Relaxed);
        self.state.stoppable.store(true, Ordering::Relaxed);
    }

    /// `result` of a write into the vault this job imports into. Its failure
    /// stays the job's answer through every later [`Job::settle`], even after
    /// a stop: the vault did not take what the import wrote. The stop itself
    /// is no failed write, and neither is a session that closed under the
    /// import ([`UprivError::VaultNotOpen`]): whatever closed it settles what
    /// the session held, and a stop that came with it, a quit's or the
    /// person's, is the answer.
    pub(crate) fn import_write<T>(&self, result: Result<T>) -> Result<T> {
        result.inspect_err(|error| {
            if !matches!(error, UprivError::JobStopped | UprivError::VaultNotOpen(_)) {
                self.state
                    .import_write_failed
                    .store(true, Ordering::Relaxed);
            }
        })
    }

    /// A failure that comes after a stop reads as the stop: the write that
    /// [`JobWriter`] refused surfaces as whatever error its caller wraps it in.
    /// A failed write into the vault the job imports into stays as it is
    /// ([`Job::import_write`]).
    pub(crate) fn settle<T>(&self, result: Result<T>) -> Result<T> {
        match result {
            // A stop must not hide a file the person may need to remove.
            Err(UprivError::PlainExportCleanupFailed) => result,
            Err(_)
                if self.is_stopped() && !self.state.import_write_failed.load(Ordering::Relaxed) =>
            {
                Err(UprivError::JobStopped)
            }
            other => other,
        }
    }

    /// `inner`, refusing every write once a stop was asked for.
    pub(crate) fn writer<W: Write>(&self, inner: W) -> JobWriter<'_, W> {
        JobWriter { inner, job: self }
    }

    /// `inner`, counting each byte read as done.
    pub(crate) fn progress_reader<R: Read>(&self, inner: R) -> ProgressReader<'_, R> {
        ProgressReader { inner, job: self }
    }
}

impl Drop for Job {
    fn drop(&mut self) {
        let Some((registry, id)) = self.listed.take() else {
            return;
        };
        lock(registry).running.remove(&id);
    }
}

fn job_log_fields(kind: JobKind, vault_id: Option<&str>) -> Vec<(&'static str, &str)> {
    let mut fields = vec![("job", kind.as_str())];
    if let Some(id) = vault_id {
        fields.push(("id", id));
    }
    fields
}

/// The level of a job's start, and of its end when `outcome` is `done`. One
/// file streamed into an open vault is DEBUG: an import of thousands of files
/// would otherwise push every other line out of the log.
fn routine_level(kind: JobKind) -> LogLevel {
    if kind == JobKind::FileImport {
        LogLevel::Debug
    } else {
        LogLevel::Info
    }
}

fn log_started(kind: JobKind, vault_id: Option<&str>) {
    log_event(
        routine_level(kind),
        "job_started",
        &job_log_fields(kind, vault_id),
    );
}

/// Where the last panic in this process happened, set by the app's panic hook
/// through [`note_panic`] and read by the job that panic ends.
static LAST_PANIC: Mutex<Option<String>> = Mutex::new(None);

/// Keep where a panic happened, for the log line of the job it ends. The app's
/// panic hook calls this. It never waits for a lock, and it keeps the source
/// file from its crate folder on, so no folder of the machine reaches the log.
pub fn note_panic(location: Option<&std::panic::Location<'_>>) {
    let Some(location) = location else {
        return;
    };
    if let Ok(mut slot) = LAST_PANIC.try_lock() {
        *slot = Some(format!(
            "{}:{}",
            source_from_crate(location.file()),
            location.line()
        ));
    }
}

/// `…/upriv-core/src/vault/export.rs` → `upriv-core/src/vault/export.rs`.
fn source_from_crate(file: &str) -> String {
    let parts: Vec<&str> = file.split(['/', '\\']).collect();
    let from = parts
        .iter()
        .rposition(|part| *part == "src")
        .map_or(parts.len().saturating_sub(1), |src| src.saturating_sub(1));
    parts[from..].join("/")
}

/// Where the last panic in this process happened, or `unknown`.
pub(crate) fn last_panic_at() -> String {
    LAST_PANIC
        .try_lock()
        .ok()
        .and_then(|slot| slot.clone())
        .unwrap_or_else(|| "unknown".to_string())
}

/// Log a panic that ended the request `method`, with where it happened: the
/// app gets `internal_error`, which names no place. A job the panic ended
/// logged its own line first. A method that is not an RPC name is `unknown`.
pub fn log_request_panic(method: &str) {
    let at = last_panic_at();
    log_event(
        LogLevel::Error,
        "rpc_panicked",
        &[("method", rpc_name_or_unknown(method)), ("at", at.as_str())],
    );
}

/// `method` when it reads as an RPC name (`vault_export`), else `unknown`.
fn rpc_name_or_unknown(method: &str) -> &str {
    let is_rpc_name = !method.is_empty()
        && method.len() <= 64
        && method
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_');
    if is_rpc_name {
        method
    } else {
        "unknown"
    }
}

fn log_panicked(kind: JobKind, vault_id: Option<&str>, started: Instant) {
    let elapsed = started.elapsed().as_secs().to_string();
    let at = last_panic_at();
    let mut fields = job_log_fields(kind, vault_id);
    fields.extend([
        ("elapsed_s", elapsed.as_str()),
        ("outcome", "failed"),
        ("reason", "panic"),
        ("at", at.as_str()),
    ]);
    log_event(LogLevel::Error, "job_ended", &fields);
}

/// The `outcome` of a job that answered `result`: `done`, or `stopped` for a
/// stop, also one that ended the job with what it kept (`ends_as_stopped`).
/// A failure answers its error, which logs `failed` with why.
fn ended_outcome<T>(
    result: &Result<T>,
    ends_as_stopped: bool,
) -> std::result::Result<&'static str, &UprivError> {
    match result {
        Ok(_) if ends_as_stopped => Ok("stopped"),
        Ok(_) => Ok("done"),
        Err(UprivError::JobStopped) => Ok("stopped"),
        Err(error) => Err(error),
    }
}

/// Why a job failed, without a path or secret. Auth and memory refusals keep
/// their own codes; everything else goes through [`classify_write_failure`].
fn job_failure_class(error: &UprivError) -> WriteFailureClass {
    let (reason, kind) = match error {
        UprivError::WrongPassword => ("wrong_password", "auth"),
        UprivError::PasswordOutdated => ("password_outdated", "auth"),
        UprivError::PasswordChangeInterrupted => ("password_change_interrupted", "auth"),
        UprivError::VaultUnlockBlocked { .. } => ("unlock_blocked", "auth"),
        UprivError::InsufficientRam { .. } => ("insufficient_ram", "memory"),
        _ => return classify_write_failure(error),
    };
    WriteFailureClass {
        reason,
        kind,
        os: None,
    }
}

/// `outcome` is `done`, `stopped`, or `failed` ([`ended_outcome`]); a failure
/// adds why ([`job_failure_class`]).
fn log_ended<T>(
    kind: JobKind,
    vault_id: Option<&str>,
    result: &Result<T>,
    ends_as_stopped: bool,
    started: Instant,
) {
    let elapsed = started.elapsed().as_secs().to_string();
    let mut fields = job_log_fields(kind, vault_id);
    fields.push(("elapsed_s", elapsed.as_str()));
    let error = match ended_outcome(result, ends_as_stopped) {
        Ok(outcome) => {
            fields.push(("outcome", outcome));
            let level = match outcome {
                "done" => routine_level(kind),
                _ => LogLevel::Info,
            };
            log_event(level, "job_ended", &fields);
            return;
        }
        Err(error) => error,
    };
    let class = job_failure_class(error);
    let os = class.os.map(|code| code.to_string());
    fields.push(("outcome", "failed"));
    fields.push(("reason", class.reason));
    fields.push(("kind", class.kind));
    if let Some(code) = os.as_deref() {
        fields.push(("os", code));
    }
    log_event(LogLevel::Warn, "job_ended", &fields);
}

/// Fails each write once its job is asked to stop, so a long copy ends at its
/// next block instead of finishing the file.
pub(crate) struct JobWriter<'a, W> {
    inner: W,
    job: &'a Job,
}

impl<W: Write> Write for JobWriter<'_, W> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        if self.job.halted() {
            return Err(std::io::Error::other("job stopped"));
        }
        self.inner.write(buf)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}

impl<W: Seek> Seek for JobWriter<'_, W> {
    fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
        self.inner.seek(pos)
    }
}

/// Reads how far one job got, as [`job_status`] does for a listed job.
#[derive(Debug, Clone)]
pub(crate) struct JobWatch(Arc<JobState>);

impl JobWatch {
    /// A close writes one backup. Its skip may arrive before backup_step opens.
    pub(super) fn skip_close_backup(&self) {
        self.0.backup_skip.store(true, Ordering::Relaxed);
    }

    /// Stop the backup zip its job writes now, and nothing after it: rotation
    /// goes on. `false` when no zip is being written ([`Job::backup_step`]).
    pub(super) fn stop_backup(&self) -> bool {
        self.0.stop_backup()
    }

    pub(crate) fn status(&self) -> JobStatus {
        status_of(&self.0)
    }
}

/// Moves its job's progress by the bytes read through it, and fails each read
/// once the job is asked to stop.
pub(crate) struct ProgressReader<'a, R> {
    inner: R,
    job: &'a Job,
}

impl<R: Read> Read for ProgressReader<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.job.halted() {
            return Err(std::io::Error::other("job stopped"));
        }
        let read = self.inner.read(buf)?;
        self.job.advance(read as u64);
        Ok(read)
    }
}

impl<R: Seek> Seek for ProgressReader<'_, R> {
    fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
        self.inner.seek(pos)
    }
}

/// How far the job `id` got, or `None` when it is not running: not started
/// yet, or already ended.
pub fn job_status(id: &str) -> Option<JobStatus> {
    status_in(&JOBS, id)
}

/// The id of a running job on `vault_id` whose kind is in `kinds`, if any.
/// Used by `vault_list` so a window that lost its in-memory job handle (e.g.
/// after a reload) can re-attach progress and Stop to an in-flight create or
/// import.
pub(crate) fn active_job_for_vault(vault_id: &str, kinds: &[JobKind]) -> Option<String> {
    active_job_for_vault_in(&JOBS, vault_id, kinds)
}

fn active_job_for_vault_in(
    registry: Registry,
    vault_id: &str,
    kinds: &[JobKind],
) -> Option<String> {
    let jobs = lock(registry);
    jobs.running
        .iter()
        .find(|(_, state)| {
            state.vault_id.as_deref() == Some(vault_id)
                && state.kind.is_some_and(|kind| kinds.contains(&kind))
        })
        .map(|(id, _)| id.clone())
}

fn status_in(registry: Registry, id: &str) -> Option<JobStatus> {
    let jobs = lock(registry);
    Some(status_of(jobs.running.get(id)?))
}

fn status_of(state: &JobState) -> JobStatus {
    let bytes_total = state.bytes_total.load(Ordering::Relaxed);
    let bytes_done = state.bytes_done.load(Ordering::Relaxed);
    JobStatus {
        files_done: state.files_done.load(Ordering::Relaxed),
        bytes_done: if bytes_total > 0 {
            bytes_done.min(bytes_total)
        } else {
            bytes_done
        },
        bytes_total,
        stoppable: state.stoppable.load(Ordering::Relaxed),
        step: JobStep::of_slot(state.step.load(Ordering::Relaxed)),
    }
}

/// Ask the job `id` to stop. A job in its last step refuses with
/// [`UprivError::JobNotStoppable`]; a malformed id with
/// [`UprivError::JobIdInvalid`].
pub fn stop_job(id: &str) -> Result<JobStop> {
    stop_in(&JOBS, id)
}

fn stop_in(registry: Registry, id: &str) -> Result<JobStop> {
    if !is_valid_job_id(id) {
        return Err(UprivError::JobIdInvalid);
    }
    let mut jobs = lock(registry);
    if let Some(state) = jobs.running.get(id) {
        if !state.stoppable.load(Ordering::Relaxed) {
            return Err(UprivError::JobNotStoppable);
        }
        state.stop.store(true, Ordering::Relaxed);
        return Ok(JobStop::Stopping);
    }
    if !jobs.stopped_early.iter().any(|early| early == id) {
        if jobs.stopped_early.len() == EARLY_STOPS_KEPT {
            jobs.stopped_early.pop_front();
        }
        jobs.stopped_early.push_back(id.to_string());
    }
    Ok(JobStop::Kept)
}

/// Upriv is quitting: stop every running job that can still stop, and every
/// one that starts later in this process, such as a request still waiting for
/// its lane. A job in its last step finishes. Returns how many were stopped.
pub fn stop_all_jobs() -> usize {
    stop_all_in(&JOBS)
}

/// [`stop_all_jobs`] ran: a job stopped now was stopped by the quit, not by
/// the person.
pub(crate) fn is_quitting() -> bool {
    lock(&JOBS).quitting
}

/// Stop the backup the job `id` writes before its change (a password
/// change's Back up first), and let the job go on without it: the partial
/// zip is removed, and the job answers that the backup was stopped. `false`
/// when the job is not writing one now: it has none, or it went past it. A
/// malformed id is [`UprivError::JobIdInvalid`].
pub fn skip_job_backup(id: &str) -> Result<bool> {
    skip_backup_in(&JOBS, id)
}

fn skip_backup_in(registry: Registry, id: &str) -> Result<bool> {
    if !is_valid_job_id(id) {
        return Err(UprivError::JobIdInvalid);
    }
    let jobs = lock(registry);
    Ok(jobs
        .running
        .get(id)
        .is_some_and(|state| state.stop_backup()))
}

/// Delete now for the job `id`: from its next check it removes what it has
/// not overwritten yet, with no overwrite ([`Job::hurried`]). `false` when no
/// job runs under that id. A malformed id is [`UprivError::JobIdInvalid`].
pub fn hurry_job(id: &str) -> Result<bool> {
    hurry_in(&JOBS, id)
}

fn hurry_in(registry: Registry, id: &str) -> Result<bool> {
    if !is_valid_job_id(id) {
        return Err(UprivError::JobIdInvalid);
    }
    let jobs = lock(registry);
    let Some(state) = jobs.running.get(id) else {
        return Ok(false);
    };
    state.hurry.store(true, Ordering::Relaxed);
    Ok(true)
}

fn stop_all_in(registry: Registry) -> usize {
    let mut jobs = lock(registry);
    jobs.quitting = true;
    let mut stopped = 0;
    for state in jobs.running.values() {
        if state.stoppable.load(Ordering::Relaxed) {
            state.stop.store(true, Ordering::Relaxed);
            stopped += 1;
        }
    }
    stopped
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::test_job_id;

    fn registry() -> Registry {
        Box::leak(Box::default())
    }

    #[test]
    fn status_follows_the_job_until_it_is_dropped() {
        let id = test_job_id();
        let job = Job::start(&id).unwrap();
        assert_eq!(
            job_status(&id),
            Some(JobStatus {
                files_done: 0,
                bytes_done: 0,
                bytes_total: 0,
                stoppable: true,
                step: None,
            })
        );
        job.set_total(10);
        job.advance(4);
        job.set_step(JobStep::RewritingFiles);
        assert_eq!(
            job_status(&id),
            Some(JobStatus {
                files_done: 0,
                bytes_done: 4,
                bytes_total: 10,
                stoppable: true,
                step: Some(JobStep::RewritingFiles),
            })
        );
        for step in JobStep::ALL {
            assert_eq!(JobStep::of_slot(step.slot()), Some(step));
        }
        assert_eq!(JobStep::of_slot(0), None);
        job.advance(20);
        assert_eq!(job_status(&id).unwrap().bytes_done, 10);
        // A step that measures its own work counts from zero.
        job.begin(JobStep::UpdatingKeyCopies, 4);
        assert_eq!(
            job_status(&id),
            Some(JobStatus {
                files_done: 0,
                bytes_done: 0,
                bytes_total: 4,
                stoppable: true,
                step: Some(JobStep::UpdatingKeyCopies),
            })
        );
        drop(job);
        assert_eq!(job_status(&id), None);
    }

    #[test]
    fn a_stop_reaches_the_running_job() {
        let id = test_job_id();
        let job = Job::start(&id).unwrap();
        job.ensure_running().unwrap();
        assert_eq!(stop_job(&id).unwrap(), JobStop::Stopping);
        assert!(matches!(job.ensure_running(), Err(UprivError::JobStopped)));
    }

    #[test]
    fn a_stop_before_the_start_ends_the_job_once() {
        let id = test_job_id();
        assert_eq!(stop_job(&id).unwrap(), JobStop::Kept);
        assert!(matches!(Job::start(&id), Err(UprivError::JobStopped)));
        // The stop was claimed; the id can run again.
        let job = Job::start(&id).unwrap();
        job.ensure_running().unwrap();
    }

    #[test]
    fn an_id_runs_once_at_a_time() {
        let id = test_job_id();
        let _job = Job::start(&id).unwrap();
        assert!(matches!(Job::start(&id), Err(UprivError::JobIdInvalid)));
    }

    #[test]
    fn ids_carry_no_path_or_name() {
        for id in [
            "",
            "../x",
            "a b",
            "a/b",
            "é",
            &"x".repeat(JOB_ID_MAX_BYTES + 1),
        ] {
            assert!(matches!(Job::start(id), Err(UprivError::JobIdInvalid)));
            assert!(matches!(stop_job(id), Err(UprivError::JobIdInvalid)));
        }
    }

    #[test]
    fn early_stops_are_bounded() {
        let first = test_job_id();
        stop_job(&first).unwrap();
        for _ in 0..EARLY_STOPS_KEPT {
            stop_job(&test_job_id()).unwrap();
        }
        // The oldest stop was dropped, so its job runs.
        let job = Job::start(&first).unwrap();
        job.ensure_running().unwrap();
    }

    #[test]
    fn the_last_step_refuses_a_stop_and_reports_it() {
        let id = test_job_id();
        let job = Job::start(&id).unwrap();
        job.final_step().unwrap();
        assert!(!job_status(&id).unwrap().stoppable);
        assert!(matches!(stop_job(&id), Err(UprivError::JobNotStoppable)));
        job.ensure_running().unwrap();
    }

    #[test]
    fn a_stop_that_came_first_keeps_the_last_step_from_starting() {
        let id = test_job_id();
        let job = Job::start(&id).unwrap();
        stop_job(&id).unwrap();
        assert!(matches!(job.final_step(), Err(UprivError::JobStopped)));
        assert!(job_status(&id).unwrap().stoppable);
    }

    #[test]
    fn run_returns_the_work_and_frees_the_id() {
        let registry = registry();
        let out = Job::run_in(registry, "done", JobKind::BackupWrite, None, |job| {
            job.ensure_running()?;
            Ok(7)
        });
        assert_eq!(out.unwrap(), 7);
        assert!(status_in(registry, "done").is_none());
    }

    #[test]
    fn a_failed_import_write_survives_a_stop_and_every_later_settle() {
        let job = Job::stopped_by(Arc::new(AtomicBool::new(true)));
        let failed = job.import_write::<()>(Err(UprivError::Io(std::io::Error::other("write"))));
        assert!(matches!(
            job.settle(job.settle(failed)),
            Err(UprivError::Io(_))
        ));
        // Any later failure stays as it is too.
        assert!(matches!(
            job.settle::<()>(Err(UprivError::VaultBusy)),
            Err(UprivError::VaultBusy)
        ));
    }

    #[test]
    fn a_stop_that_ends_a_write_of_an_import_is_no_failed_write() {
        let job = Job::stopped_by(Arc::new(AtomicBool::new(true)));
        let stopped = job.import_write::<()>(Err(UprivError::JobStopped));
        assert!(matches!(job.settle(stopped), Err(UprivError::JobStopped)));
        // A read the stop cut short after it reads as the stop too.
        let cut = Err(UprivError::Io(std::io::Error::other("read")));
        assert!(matches!(job.settle::<()>(cut), Err(UprivError::JobStopped)));
    }

    #[test]
    fn a_drive_lost_under_an_import_is_the_answer_over_a_stop() {
        let job = Job::stopped_by(Arc::new(AtomicBool::new(true)));
        let lost = job.import_write::<()>(Err(UprivError::VaultDriveLost));
        assert!(matches!(job.settle(lost), Err(UprivError::VaultDriveLost)));
    }

    #[test]
    fn a_session_closed_under_an_import_reads_as_the_stop_that_came_with_it() {
        let gone = || UprivError::VaultNotOpen("notes".into());
        let job = Job::stopped_by(Arc::new(AtomicBool::new(true)));
        let closed = job.import_write::<()>(Err(gone()));
        assert!(matches!(job.settle(closed), Err(UprivError::JobStopped)));

        // With no stop, the closed session is what the import answers.
        let running = Job::stopped_by(Arc::new(AtomicBool::new(false)));
        let closed = running.import_write::<()>(Err(gone()));
        assert!(matches!(
            running.settle(closed),
            Err(UprivError::VaultNotOpen(_))
        ));
    }

    #[test]
    fn run_reads_a_failure_after_a_stop_as_the_stop() {
        let registry = registry();
        let out: Result<()> = Job::run_in(registry, "stopped", JobKind::VaultExport, None, |_| {
            stop_in(registry, "stopped").unwrap();
            Err(UprivError::VaultBusy)
        });
        assert!(matches!(out, Err(UprivError::JobStopped)));
    }

    #[test]
    fn run_keeps_a_failure_without_a_stop() {
        let registry = registry();
        let out: Result<()> = Job::run_in(registry, "failed", JobKind::VaultImport, None, |_| {
            Err(UprivError::VaultBusy)
        });
        assert!(matches!(out, Err(UprivError::VaultBusy)));
    }

    #[test]
    fn run_honors_a_stop_that_arrived_while_it_waited() {
        let registry = registry();
        assert_eq!(stop_in(registry, "queued").unwrap(), JobStop::Kept);
        let mut ran = false;
        let out = Job::run_in(registry, "queued", JobKind::VaultOpen, None, |_| {
            ran = true;
            Ok(())
        });
        assert!(matches!(out, Err(UprivError::JobStopped)));
        assert!(!ran);
    }

    /// A wait before the job starts ends on its stop, on a quit, or at once
    /// for an id the start refuses, and the stop is still there for the job
    /// to refuse on.
    #[test]
    fn a_job_not_started_is_refused_after_its_stop_or_a_quit() {
        let registry = registry();
        assert!(!Job::refused_before_start_in(registry, "waiting"));
        assert!(Job::refused_before_start_in(registry, "../waiting"));
        assert!(matches!(
            Job::start_in(registry, "../waiting"),
            Err(UprivError::JobIdInvalid)
        ));
        stop_in(registry, "other").unwrap();
        assert!(!Job::refused_before_start_in(registry, "waiting"));
        stop_in(registry, "waiting").unwrap();
        assert!(Job::refused_before_start_in(registry, "waiting"));
        assert!(matches!(
            Job::start_in(registry, "waiting"),
            Err(UprivError::JobStopped)
        ));

        let quitting = self::registry();
        stop_all_in(quitting);
        assert!(Job::refused_before_start_in(quitting, "waiting"));
    }

    #[test]
    fn the_writer_refuses_once_stopped_and_settle_names_the_stop() {
        let id = test_job_id();
        let job = Job::start(&id).unwrap();
        let mut written = Vec::new();
        let mut out = job.writer(&mut written);
        out.write_all(b"before").unwrap();
        stop_job(&id).unwrap();
        assert!(out.write_all(b"after").is_err());
        assert_eq!(written, b"before");
        let failed: Result<()> = Err(UprivError::VaultBusy);
        assert!(matches!(job.settle(failed), Err(UprivError::JobStopped)));
        assert!(job.settle(Ok(())).is_ok());
    }

    #[test]
    fn the_progress_reader_counts_what_it_reads_and_stops_with_its_job() {
        let id = test_job_id();
        let job = Job::start(&id).unwrap();
        job.set_total(11);
        let mut read = Vec::new();
        job.progress_reader(&b"hello world"[..])
            .read_to_end(&mut read)
            .unwrap();
        assert_eq!(read, b"hello world");
        assert_eq!(
            job_status(&id),
            Some(JobStatus {
                files_done: 0,
                bytes_done: 11,
                bytes_total: 11,
                stoppable: true,
                step: None,
            })
        );
        stop_job(&id).unwrap();
        let mut more = Vec::new();
        assert!(job
            .progress_reader(&b"more"[..])
            .read_to_end(&mut more)
            .is_err());
    }

    #[test]
    fn a_job_ends_stopped_on_a_stop_also_when_it_keeps_what_it_did() {
        let done: Result<()> = Ok(());
        assert!(matches!(ended_outcome(&done, false), Ok("done")));
        assert!(matches!(ended_outcome(&done, true), Ok("stopped")));
        let stopped: Result<()> = Err(UprivError::JobStopped);
        assert!(matches!(ended_outcome(&stopped, false), Ok("stopped")));
        let failed: Result<()> = Err(crate::test_support::short_of_ram());
        assert!(matches!(
            ended_outcome(&failed, false),
            Err(UprivError::InsufficientRam { .. })
        ));
    }

    #[test]
    fn one_imported_file_starts_and_ends_at_debug_and_every_other_job_at_info() {
        assert_eq!(routine_level(JobKind::FileImport), LogLevel::Debug);
        for kind in [
            JobKind::VaultOpen,
            JobKind::VaultImport,
            JobKind::FileDelete,
        ] {
            assert_eq!(routine_level(kind), LogLevel::Info, "{kind:?}");
        }
    }

    #[test]
    fn a_stop_of_the_backup_alone_ends_that_backup_and_not_the_job() {
        let registry = registry();
        let job = Job::start_in(registry, "changing").unwrap();
        // No backup runs: nothing to stop.
        assert!(!skip_backup_in(registry, "changing").unwrap());
        assert!(!skip_backup_in(registry, "unknown").unwrap());
        assert!(matches!(
            skip_backup_in(registry, "../bad"),
            Err(UprivError::JobIdInvalid)
        ));

        let ((first, second), stopped_alone) = job.backup_step(|| {
            let first = job.writer(Vec::new()).write(b"zip").map(|_| ());
            assert!(skip_backup_in(registry, "changing").unwrap());
            let second = job.writer(Vec::new()).write(b"zip").map(|_| ());
            (first, second)
        });
        assert!(first.is_ok());
        assert!(second.is_err());
        assert!(stopped_alone);
        // The job goes on: its later work reads and writes, and it ends done.
        job.ensure_running().unwrap();
        assert!(job.writer(Vec::new()).write(b"rewrite").is_ok());
        assert!(!skip_backup_in(registry, "changing").unwrap());
        let ((), next) = job.backup_step(|| ());
        assert!(!next);
    }

    #[test]
    fn delete_now_reaches_the_running_job_and_does_not_stop_it() {
        let registry = registry();
        assert!(!hurry_in(registry, "deleting").unwrap(), "no job runs yet");
        assert!(matches!(
            hurry_in(registry, "../bad"),
            Err(UprivError::JobIdInvalid)
        ));
        let job = Job::start_in(registry, "deleting").unwrap();
        assert!(!job.hurried());
        assert!(hurry_in(registry, "deleting").unwrap());
        assert!(job.hurried());
        job.ensure_running().unwrap();
        assert!(!hurry_in(registry, "unknown").unwrap());
        drop(job);
        assert!(!hurry_in(registry, "deleting").unwrap(), "the job ended");

        let asked = Job::start_in(registry, "asked").unwrap();
        asked.hurry();
        assert!(asked.hurried());
    }

    #[test]
    fn quitting_stops_jobs_that_can_stop_and_refuses_new_ones() {
        let registry = registry();
        let running = Job::start_in(registry, "running").unwrap();
        let sealing = Job::start_in(registry, "sealing").unwrap();
        sealing.final_step().unwrap();
        assert_eq!(stop_all_in(registry), 1);
        assert!(matches!(
            running.ensure_running(),
            Err(UprivError::JobStopped)
        ));
        sealing.ensure_running().unwrap();
        assert!(matches!(
            Job::start_in(registry, "queued"),
            Err(UprivError::JobStopped)
        ));
        assert!(status_in(registry, "running").is_some());
        drop(running);
        assert!(status_in(registry, "running").is_none());
        assert_eq!(stop_in(registry, "running").unwrap(), JobStop::Kept);
    }

    #[test]
    fn a_job_that_panics_leaves_the_registry_and_names_its_source_from_the_crate() {
        let registry = registry();
        let panicked = std::panic::catch_unwind(|| {
            Job::run_in(
                registry,
                "panics",
                JobKind::VaultExport,
                None,
                |_| -> Result<()> { panic!("export went wrong") },
            )
        });
        assert!(panicked.is_err());
        assert!(status_in(registry, "panics").is_none());
        // The registry still takes jobs.
        Job::run_in(registry, "after", JobKind::VaultExport, None, |_| Ok(())).unwrap();

        assert_eq!(
            source_from_crate("/home/someone/upriv/dev/crates/upriv-core/src/vault/export.rs"),
            "upriv-core/src/vault/export.rs"
        );
        assert_eq!(
            source_from_crate(r"C:\Users\someone\.cargo\registry\src\x\zip-0.6.6\src\write.rs"),
            "zip-0.6.6/src/write.rs"
        );
        assert_eq!(source_from_crate("lib.rs"), "lib.rs");

        // A request's panic names its method only when it reads as one.
        assert_eq!(rpc_name_or_unknown("vault_export"), "vault_export");
        for method in ["", "../notes", "Vault Export", &"x".repeat(65)] {
            assert_eq!(rpc_name_or_unknown(method), "unknown");
        }
    }

    #[test]
    fn active_job_for_vault_finds_matching_running_job_and_clears_when_done() {
        let registry = registry();
        let kinds = [JobKind::VaultImport, JobKind::VaultCreate];
        assert_eq!(active_job_for_vault_in(registry, "downloads", &kinds), None);
        Job::run_in(
            registry,
            "import-1",
            JobKind::VaultImport,
            Some("downloads"),
            |_| {
                assert_eq!(
                    active_job_for_vault_in(registry, "downloads", &kinds).as_deref(),
                    Some("import-1")
                );
                assert_eq!(active_job_for_vault_in(registry, "other", &kinds), None);
                assert_eq!(
                    active_job_for_vault_in(registry, "downloads", &[JobKind::VaultExport]),
                    None
                );
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(active_job_for_vault_in(registry, "downloads", &kinds), None);
    }

    #[test]
    fn untracked_work_is_never_listed_or_stopped() {
        let job = Job::untracked();
        let mut out = job.writer(Vec::new());
        out.write_all(b"close backup").unwrap();
        job.ensure_running().unwrap();
        job.final_step().unwrap();
        let failed: Result<()> = Err(UprivError::VaultBusy);
        assert!(matches!(job.settle(failed), Err(UprivError::VaultBusy)));
    }

    #[test]
    fn job_failure_class_names_auth_and_memory_refusals_and_delegates_writes() {
        for (error, reason, kind) in [
            (UprivError::WrongPassword, "wrong_password", "auth"),
            (UprivError::PasswordOutdated, "password_outdated", "auth"),
            (
                UprivError::PasswordChangeInterrupted,
                "password_change_interrupted",
                "auth",
            ),
            (
                UprivError::VaultUnlockBlocked {
                    retry_after_secs: 60,
                },
                "unlock_blocked",
                "auth",
            ),
            (
                crate::test_support::short_of_ram(),
                "insufficient_ram",
                "memory",
            ),
        ] {
            let class = job_failure_class(&error);
            assert_eq!((class.reason, class.kind, class.os), (reason, kind, None));
        }

        let denied = UprivError::Io(std::io::Error::from(std::io::ErrorKind::PermissionDenied));
        let class = job_failure_class(&denied);
        assert_eq!((class.reason, class.kind), ("permission", "io"));
    }
}
