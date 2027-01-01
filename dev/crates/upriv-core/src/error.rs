//! Domain errors for `upriv-core`. Keep messages English (logs / RPC wire).
//! UI maps wire `code` strings to i18n — see `@upriv/shared` vault errors.

use std::path::PathBuf;

use thiserror::Error;

use crate::device::DeviceSystem;
use crate::folder_list::PathIssue;

#[derive(Debug, Error)]
pub enum UprivError {
    /// Path is not a data folder: no `.upriv` folder there (missing, or an
    /// entry of that name that is not a folder).
    #[error("data folder not found: missing {0}")]
    DataFolderNotFound(PathBuf),

    /// An entry named `.upriv` that is not a folder is in the folder: it is
    /// not Upriv's, so no data folder is made beside it.
    #[error("{0} is not an Upriv data folder")]
    DataFolderUnrecognized(PathBuf),

    /// This data folder is being deleted, or a delete of it did not finish:
    /// nothing opens, applies, or initializes it until the delete finishes.
    #[error("data folder is being deleted: {0}")]
    DataFolderDeleting(PathBuf),

    /// `UPRIV_DATA_FOLDER` pins the active data folder, so deleting data
    /// folders from the list is refused.
    #[error("data folder delete is unavailable while UPRIV_DATA_FOLDER is set")]
    DataFolderExplicit,

    #[error("the data folder changed since confirmation")]
    DataFolderDeleteChanged,

    /// Activity holds a vault or this data folder, so the delete cannot start.
    #[error("wait for open vaults and running work to finish before deleting the data folder")]
    DataFolderDeleteBusy,

    /// Another running Upriv holds a vault in this data folder, so the delete
    /// stops before writing its mark.
    #[error("{vault} is open in another running Upriv")]
    DataFolderDeleteRefused {
        vault: String,
        reason: DataFolderDeleteRefusal,
    },

    /// Every other file of the data folder was erased, but `left` items could
    /// not be overwritten or removed by the disk. The mark stays for Continue.
    #[error("{left} files of the data folder could not be removed")]
    DataFolderDeleteIncomplete { left: usize },

    /// A newer Upriv wrote this file: its `format_version` is above the one
    /// this Upriv reads. Nothing more of it was read, and nothing touches it.
    #[error("{} needs a newer Upriv: format_version {format_version}", .file.as_str())]
    FileTooNew {
        file: crate::settings::tolerant::FileKind,
        format_version: u64,
    },

    /// The folder a data folder list selects cannot hold a data folder now.
    #[error("this folder cannot hold a data folder now: {}", .0.as_str())]
    DataFolderUnavailable(crate::folder_probe::FolderState),

    /// A vault is open, opening, closing, or being created, or a data folder
    /// job (export or delete) is running: the data folder in use cannot change.
    #[error("wait until open, close, create, export, delete, password change, and Unlock effort change finish before switching data folder")]
    DataFolderSwitchBusy,

    /// No vault directory / id under the data folder (vault layer — not Gate).
    /// Mid-session: toast + invalidate that vault session; do not reopen DataFolderGate.
    #[error("vault not found: {0}")]
    VaultNotFound(PathBuf),

    /// `vaults/<id>/vault_settings.toml` missing or invalid.
    #[error("vault settings invalid at {path}: {detail}")]
    VaultSettingsInvalid { path: PathBuf, detail: String },

    /// Settings save refused: quiet-gated field while session open / mid-close.
    #[error("vault settings busy: close vault before changing {target}")]
    VaultSettingsBusy { target: String },

    /// `.upriv/vault_groups.toml` missing schema / unreadable (groups layer only — not Gate).
    #[error("vault groups invalid at {path}: {detail}")]
    VaultGroupsInvalid { path: PathBuf, detail: String },

    /// Named group is gone (groups layer — not a corrupt file).
    #[error("vault group not found: {0}")]
    VaultGroupNotFound(String),

    /// Something that is no vault stands where `vaults/<id>/` goes.
    #[error("vault already exists: {0}")]
    VaultAlreadyExists(PathBuf),

    /// The name's folder would be one something else already holds, on this
    /// system or on another a data folder goes to.
    #[error("vault name taken: {}", .0.id)]
    VaultNameTaken(Box<TakenName>),

    /// The data folder's drive was mounted without the letters of the vault's
    /// id: it would give the folder back under another name.
    #[error("the drive was mounted without the letters of this name")]
    VaultNameNotOnDrive,

    /// Unlock / wrap AEAD failed — treat as wrong password (do not distinguish tamper).
    #[error("wrong password")]
    WrongPassword,

    /// The password opens a header block of this vault, but the vault's files
    /// were written under a newer one: an earlier password of this vault.
    #[error("an earlier password of this vault")]
    PasswordOutdated,

    /// No header file reads, or every one is older than the vault's files. The
    /// header can be read back from the files' key copies (`vault_rebuild`).
    #[error("vault header unreadable")]
    VaultHeaderUnreadable,

    /// A password change on this vault did not finish, and this password
    /// cannot settle it: the new password the change was given does.
    #[error("a password change on this vault did not finish")]
    PasswordChangeInterrupted,

    /// Vault session is already open in this process.
    #[error("vault already open: {0}")]
    VaultAlreadyOpen(String),

    /// Close / session op but the vault is not open in this process.
    #[error("vault not open: {0}")]
    VaultNotOpen(String),

    /// Surface unlock throttle (5 failures / 60 s → 60 s block).
    #[error("vault unlock blocked for {retry_after_secs}s")]
    VaultUnlockBlocked { retry_after_secs: u64 },

    /// The free RAM cannot hold an Argon2id derive: `needed` is its memory
    /// plus the margin left to the system, in bytes, and `available` the free
    /// RAM read before it, short of `needed`. `None` when the reservation
    /// itself failed: the system reported no free RAM, or reported enough and
    /// still did not give it.
    #[error("insufficient RAM to derive vault key: {needed} bytes needed")]
    InsufficientRam { needed: u64, available: Option<u64> },

    /// A vault made moments ago did not open from the disk with the password
    /// it was made with: this device did not derive the same key from it
    /// twice, most likely through faulty RAM. The vault is not kept.
    #[error("this device did not derive the same key twice from the password")]
    KeyNotReproducible,

    /// Portable `.7z` export could not keep logical bytes in RAM.
    #[error("insufficient RAM to export portable .7z")]
    InsufficientRamExport,

    /// The free RAM cannot hold one worker of a `.7z` import: `needed` is its
    /// decoders and working space, in bytes, and `available` the free RAM
    /// read before it, short of `needed`. `None` when the system reports no
    /// free RAM.
    #[error("insufficient RAM to import a .7z: {needed} bytes needed")]
    InsufficientRamImport { needed: u64, available: Option<u64> },

    /// Work on this open vault panicked, so its session is not used again: a
    /// close ends it as a crash would, and the next open recovers the vault.
    #[error("work on this open vault failed, and its session cannot be used again")]
    VaultSessionBroken,

    /// The store Upriv works on is gone from its path, or another one is
    /// there: its drive went away while the vault was open or a job changed
    /// it. Nothing more is written, an open vault's session ends as after a
    /// crash, and the next open recovers the vault.
    #[error("the drive of this vault went away while Upriv was using it")]
    VaultDriveLost,

    /// `store/` header/index unreadable, unknown version, or AEAD fail after a good wrap.
    #[error("vault store invalid at {path}: {detail}")]
    VaultStoreInvalid { path: PathBuf, detail: String },

    /// The plaintext folder cannot be placed at `path`.
    #[error("plaintext folder refused at {path}: {}", reason.as_str())]
    PlainDestinationInvalid {
        path: PathBuf,
        reason: PlainDestinationReason,
    },

    /// A plaintext folder from an earlier session still holds files. The vault
    /// is in recovery until that folder is removed.
    #[error("a plaintext folder from an earlier session is still on disk")]
    PlainLeftover,

    /// Some vault names cannot be written as files on this system.
    #[error("{count} file names cannot be written to the plaintext folder")]
    PlainNamesUnsupported { count: usize, examples: Vec<String> },

    /// The plaintext folder's drive does not have room for the vault's files.
    #[error("plaintext folder needs {needed} bytes, {available} free")]
    PlainSpaceShort { needed: u64, available: u64 },

    /// The plaintext folder refused `count` of the vault's files on open.
    /// What was written is wiped again.
    #[error("{count} files could not be written to the plaintext folder")]
    PlainFolderUnwritable { count: usize },

    /// The plaintext folder of an open vault is not the one Upriv filled
    /// anymore, or its drive was away meanwhile. The vault keeps its files,
    /// and nothing syncs until the next unlock.
    #[error("the plaintext folder was away or was replaced")]
    PlainFolderLost,

    /// `log_get` refused to load a very large file body into memory.
    #[error("log_file_too_large: {size} bytes (max {max}) at {path}")]
    LogFileTooLarge { path: PathBuf, size: u64, max: u64 },

    /// Logical path is missing from the open-session index.
    #[error("vault path not found: {0}")]
    VaultPathNotFound(String),

    /// Create / rename / move would collide with an existing node.
    #[error("vault path exists: {0}")]
    VaultPathExists(String),

    /// No unclaimed blob of this name holds a file that can be put back: it
    /// was deleted or put back already, or no index names it.
    #[error("vault unclaimed file not found: {0}")]
    VaultUnclaimedNotFound(String),

    /// An unclaimed blob holds a copy of a file the tree names under the same
    /// id (a sync tool's copy, an earlier write of that file): it goes back
    /// only once that file is deleted, since an id names one file.
    #[error("vault unclaimed file in use: {0}")]
    VaultUnclaimedInUse(String),

    /// Full-file RPC payload exceeds the stdio / FFI envelope.
    #[error("vault file too large: {size} bytes (max {max}) at {path}")]
    VaultFileTooLarge { path: PathBuf, size: u64, max: u64 },

    /// Part of this file's data is missing or damaged, so it cannot be read in
    /// full. `path` is the logical path. The file stays in the vault, marked,
    /// and the rest of the vault is unaffected.
    #[error("vault file unreadable ({}): {path}", problem.as_str())]
    VaultFileUnreadable {
        path: String,
        problem: crate::store::FileProblem,
    },

    /// Neither index file of this vault opens, though its header does: the
    /// tree is lost and the data is not. The vault can be rebuilt from the
    /// records its blobs carry, or made again from a backup. `detail` says
    /// why the primary file was refused.
    #[error("vault index unreadable: {detail}")]
    VaultIndexUnreadable { detail: String },

    /// A rebuild was asked for a vault whose header and index open: there is
    /// nothing to rebuild, and a rebuild would only lose what the index alone
    /// holds.
    #[error("the vault index opens, so there is nothing to rebuild")]
    VaultRebuildNotNeeded,

    /// A password change needs room for its largest file, twice the index,
    /// and a margin on the drive of the data folder.
    #[error("the password change needs {needed} bytes free, {available} free")]
    PasswordChangeSpaceShort { needed: u64, available: u64 },

    /// The disk cannot read the file at `path`, a logical path, so the
    /// password change that was rewriting it stopped: the vault keeps the
    /// password it had, and the file its key.
    #[error("the password change cannot read a file from the disk")]
    PasswordChangeFileUnread { path: String },

    /// This vault is being deleted, or a delete of it did not finish: nothing
    /// opens or changes it until the delete ends.
    #[error("this vault is being deleted")]
    VaultDeleting,

    /// An import has not finished this vault: one still fills it, a create or
    /// a store copy that a quit or a crash cut off waits for the launch sweep
    /// to remove it, or an import cut off left its `[importing]` mark, which
    /// only the person's unlock drops. Refused before any lock, so an unlock
    /// never waits behind that work.
    #[error("this vault's import has not finished")]
    VaultImportUnfinished,

    /// The discard of an import that has not finished (`vault_discard_import`)
    /// named a vault no import is filling: its `vault_settings.toml` holds no
    /// `[importing]`, and no create of it is recorded as unfinished. It is
    /// left as it is.
    #[error("no import is filling this vault")]
    VaultNotImporting,

    /// `runtime/<id>.lock` is held by a live process (this host or another).
    #[error("vault open elsewhere: {0}")]
    VaultOpenElsewhere(PathBuf),

    /// Virtual mount failed (missing FUSE/WinFsp, busy mountpoint, …).
    #[error("vault mount failed: {0}")]
    VaultMountFailed(String),

    /// Import `.zip` / `.7z` path is relative, missing, or unreadable.
    /// Not transport `io_error` — that wire code is mapped to the data folder toast.
    #[error("import archive unreadable: {0}")]
    ImportArchiveNotFound(PathBuf),

    /// A chosen archive that an import cannot use: it does not read, nothing
    /// in it can go into a vault, a path in it is unsafe, or it is a vault's
    /// `.zip` that names no vault or unpacks far past its size. The archive
    /// is at fault, not the vault it was for.
    #[error("the archive cannot be imported: {detail}")]
    ImportArchiveInvalid { detail: String },

    /// OS path for `vault_fs_import_os_file` is relative, missing, a symlink,
    /// not a regular file, inside this vault's `store/`, or failed while it
    /// was read; `reason` says which (wire `details.reason`), so the file is
    /// told from a failure of the vault it goes into.
    /// Not `io_error` (data folder toast) and not `workspace_path_*` (Gate).
    #[error("import source unreadable: {path}")]
    ImportSourceUnreadable {
        path: PathBuf,
        reason: ImportBlockReason,
    },

    /// The walk of the chosen file or folder, or the file list of a chosen
    /// archive, holds items that cannot be imported, so nothing was: no vault
    /// made, none unlocked. Every one is counted; the first
    /// `IMPORT_BLOCKED_LIST_MAX` (`vault/os_import.rs`) are named by their
    /// path from the chosen item, its own name first (an archive's file by its
    /// path from the vault's top, as the archive names it). `whole` when
    /// nothing would be left to import without them. Wire `details`, never
    /// the log.
    #[error("{count} items of the chosen file or folder cannot be imported")]
    ImportBlocked {
        count: usize,
        items: Vec<ImportBlockedItem>,
        whole: bool,
    },

    /// The data folder's drive cannot hold what an import would put in the
    /// vault, checked before anything is written.
    #[error("the import needs {needed} bytes free, {available} free")]
    ImportSpaceShort { needed: u64, available: u64 },

    /// The files of a chosen archive take far more room than the archive
    /// (`vault/archive_import.rs`), so the person says whether to go on, before
    /// a vault is made. `packed` is the archive's size, and `bytes` and `files`
    /// what its files hold and how many there are.
    #[error("the archive of {packed} bytes unpacks to {bytes} bytes in {files} files")]
    ImportUnpacksLarge { packed: u64, bytes: u64, files: u64 },

    /// The chosen file or folder stopped answering while its files were
    /// copied: its drive was removed, or its network share or storage-access
    /// tree went away. The import ends there, and what got in stays.
    #[error("the chosen file or folder no longer answers")]
    ImportSourceGone,

    /// This vault must be closed first (export, a password or Unlock effort
    /// change, Finish, or a rebuild).
    #[error("close this vault first")]
    VaultMustBeClosed,

    /// Export, a password or Unlock effort change, Finish, or a rebuild already
    /// holds this vault.
    #[error("vault is busy")]
    VaultBusy,

    /// A password change was asked for the password the vault already has.
    #[error("the new password is the current one")]
    PasswordUnchanged,

    /// An Unlock effort change was asked for the cost already in the header.
    /// Not a broken `vault_settings.toml` and not a broken `vault.header`.
    #[error("the unlock effort is already this one")]
    KdfUnchanged,

    /// A Storage change was asked for the storage value `vault_settings.toml`
    /// already shows. Refused before the password is checked.
    #[error("the storage is already this one")]
    StorageUnchanged,

    /// A copy in a vault's file manager found no clipboard bridge to mark it
    /// sensitive: the app copies it on its own, unmarked.
    #[error("no sensitive clipboard on this system")]
    ClipboardUnavailable,

    /// A vault in this data folder is open, closing, or held by other work, so
    /// the data folder cannot be exported now.
    #[error("close every vault and wait for its work to finish before exporting the data folder")]
    DataFolderExportBusy,

    /// A job was stopped: by the person, by an auto-close set to close on
    /// time, or because Upriv is quitting. What it had written was removed.
    #[error("job stopped")]
    JobStopped,

    /// A job id is malformed or already names a running job.
    #[error("job id is malformed or already running")]
    JobIdInvalid,

    /// What the person confirmed is not what is there now. Nothing was
    /// overwritten.
    #[error("the selection changed since it was checked")]
    OverwriteChanged,

    /// The job is in its last step, which always finishes once it begins.
    #[error("this work can no longer be stopped")]
    JobNotStoppable,

    /// The data folder is being exported. Another export, a new vault, and a
    /// backup delete or pin wait until it ends.
    #[error("the data folder is being exported")]
    DataFolderExporting,

    #[error("a recovery record cannot be copied safely")]
    DataFolderExportInvalidRecord,

    /// A copy is reading this backup (a backup export, a create from a
    /// backup). Delete and pin wait until it ends.
    #[error("this backup is being copied")]
    BackupInUse,

    /// The chosen folder's drive does not have room for the exported file.
    #[error("the export does not fit in the free space of the chosen drive")]
    ExportSpaceShort,

    /// The file system of the chosen folder's drive holds no file as large as
    /// the exported one (FAT32 stops at 4 GiB).
    #[error("the export is larger than a file of the chosen drive can be")]
    ExportFileTooLarge,

    /// An export cannot go inside a `.upriv` folder: a data-folder copy would
    /// contain itself, and any export would write into a data folder.
    #[error("an export cannot write inside .upriv: {0}")]
    ExportDestinationReserved(PathBuf),

    /// The folder chosen for an export is gone, is no folder, or does not
    /// answer.
    #[error("the folder chosen for the export was not found: {0}")]
    ExportFolderNotFound(PathBuf),

    #[error("plaintext recovery unavailable for this destination")]
    PlainExportRecoveryUnavailable,

    #[error("check the export folder for an unfinished unencrypted file")]
    PlainExportCleanupFailed,

    /// A path of this device could fall under its account folder, which
    /// cannot be determined (no home, no account) or matches only ignoring
    /// case: its portable spelling is unknown, so nothing that keeps it is written.
    #[error("the account folder of this path cannot be determined")]
    AccountFolderUnknown,

    /// The zip name breaks a rule of some system the copy may unzip on.
    #[error("the data folder zip name is not a portable file name")]
    DataFolderExportNameInvalid,

    /// The chosen folder already holds a zip with this name, or one still
    /// being written. Nothing is replaced.
    #[error("the chosen folder already has {0}")]
    DataFolderExportNameTaken(PathBuf),

    /// This device has no ID for this run, so its folder lists are not used
    /// and a plain-text vault does not open.
    #[error("this device has no ID")]
    DeviceUnknown,

    /// Another device still has a plain-text folder of this vault on record.
    /// The vault cannot be deleted until that folder is wiped there or forgotten.
    #[error("plain-text files of this vault remain on device {device} at {path}")]
    VaultPlainElsewhere {
        device: String,
        system: crate::device::DeviceSystem,
        path: String,
    },

    /// This device recorded a plain-text folder of this vault on a drive that
    /// cannot be proven here: unplugged, not answering, or another drive in
    /// its place. The vault does not open until the drive is back or the
    /// record is forgotten.
    #[error(
        "plain-text files of this vault are on device {device} at {path}, which cannot be reached"
    )]
    PlainFolderUnreachable {
        device: String,
        system: crate::device::DeviceSystem,
        path: String,
        /// The folder answers with a marker a newer Upriv wrote.
        too_new: bool,
    },

    /// A plain-text record of this vault in `state.json` does not read, so
    /// no device can tell where its folder is. The vault does not unlock,
    /// and is not deleted, until the person forgets that record.
    #[error("a plain-text record of vault {0} cannot be read")]
    PlainRecordUnreadable(String),

    /// A change to a folder list that breaks its rules: row numbers, or a
    /// selection that names no row.
    #[error("folder list change refused: {detail}")]
    FolderListInvalid { detail: String },

    /// A row's path that its list refuses for its device's system.
    #[error("folder path refused ({}): {path}", issue.as_str())]
    FolderPathRefused { path: String, issue: PathIssue },

    /// Two rows of one device group, or a row and the folder of a fixed
    /// choice, name the same folder.
    #[error("folder already in the list: {path}")]
    FolderPathDuplicate { path: String },

    /// An unlocked folder row that an open vault uses right now.
    #[error("a vault is open in {path}")]
    FolderInUse { path: String },

    /// A plain-text vault with no unlocked folder in its list on this device.
    #[error("this device has no unlocked folder for the vault")]
    UnlockedFolderUnset,

    /// No choice of the unlocked folder chain can take the vault's folder.
    #[error("no unlocked folder can take this vault: {0}")]
    UnlockedFolderUnavailable(PathBuf),

    /// FUSE or WinFsp is not installed: no encrypted vault gets an unlocked folder.
    #[error("the unlocked folder driver is not installed")]
    MountDriverMissing,

    /// The folder's file system cannot hold an encrypted vault's unlocked
    /// folder (exFAT or FAT on Windows).
    #[error("this file system cannot hold an unlocked folder: {0}")]
    MountUnsupported(PathBuf),

    /// No folder of the backup chain could take the zip, the data folder
    /// included. The reason is the first folder's.
    #[error("no backup folder can take a zip now: {}", .0.as_str())]
    BackupUnavailable(crate::folder_probe::FolderState),

    /// A backup name that is too long or holds only characters a system refuses.
    #[error("this backup name cannot be used")]
    BackupNameInvalid,

    /// A backup name that does not fit in the zip's file name where it is,
    /// even with no id: the path would pass Windows' limit, or the name 255
    /// bytes. The window stops at the room the backup's listing gives.
    #[error("this backup name is too long for its folder")]
    BackupNameTooLong,

    /// Another program held a file Upriv had to rename (Windows). One it only
    /// had to open fails as [`UprivError::Io`], told apart by `host_fs::is_held`.
    #[error("another program is using the file")]
    FileInUse,

    #[error(transparent)]
    Io(#[from] std::io::Error),
}

pub type Result<T> = std::result::Result<T, UprivError>;

/// Why a data folder delete stopped before writing its mark.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DataFolderDeleteRefusal {
    /// Another running Upriv holds this vault's runtime lock.
    VaultOpenElsewhere,
}

impl DataFolderDeleteRefusal {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::VaultOpenElsewhere => "vault_open_elsewhere",
        }
    }
}

/// Why a plaintext folder cannot be placed. Wire `details.reason`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlainDestinationReason {
    /// Inside `.upriv`, or the folder would contain the data folder.
    Reserved,
    /// Another vault's: one of the same name, in another data folder.
    AnotherVault,
    /// The folder already holds files that are not this vault's.
    Occupied,
    /// The path is a file, a link, or not a real folder.
    NotAFolder,
    /// App-private storage on a phone. Other apps could not open the files.
    PrivateStorage,
}

/// A name no new vault takes, by the id it gives. Wire: an entry of
/// `takenNames`, and the details of `vault_name_taken`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TakenName {
    pub id: String,
    pub by: NameHolder,
}

/// What holds a taken name. Wire `reason`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NameHolder {
    /// Another vault, of this name.
    Vault { name: String },
    /// An entry of `upriv-backups/`, beside `.upriv`, that is no vault's.
    BackupsFolder,
    /// The folder of the backups of another vault, of the name `vault`, that
    /// had this name before.
    WaitingBackups {
        vault: String,
        folder: String,
        why: FolderWait,
    },
}

/// Why a folder of a renamed vault's backups still has the name of an earlier
/// id of it. Wire `details.why`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FolderWait {
    /// Its drive is away, or stuck.
    Away,
    /// It answers, and could not take the new name.
    NotRenamed,
    /// Another device wrote there, and only that one renames it: its record
    /// key ([`crate::device::ThisDevice::record_key`]) and its system.
    OtherDevice { id: String, system: DeviceSystem },
}

/// One line of an import's list: an item that cannot be imported, found
/// before anything is made, or a file a copy left out.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImportBlockedItem {
    /// From the chosen item, its own name first, `/` between names; an
    /// archive's file by its path from the vault's top, as the archive names
    /// it.
    pub path: String,
    pub reason: ImportBlockReason,
    /// A folder none of whose files a copy got in: how many it held. Its
    /// reason is the one most of them failed with. `None` on every other line.
    pub files: Option<usize>,
}

/// Why an item cannot be imported. Wire `details.items[].reason`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImportBlockReason {
    /// The system does not let this user read it.
    Permission,
    /// It was gone by the time it was read.
    Missing,
    /// Reading it failed for another reason.
    Unreadable,
    /// A socket, pipe, or device, which holds no content to copy.
    Special,
    /// The chosen item is a link. Links inside a chosen folder are skipped.
    Link,
    /// Larger than a vault holds as one file, or than the data folder's drive
    /// does (FAT32).
    TooLarge,
    /// An archive packed it in a way Upriv does not read.
    Unsupported,
    /// A `.zip` holds it locked with a password of its own.
    Locked,
    /// Its data in the archive is damaged, or was packed after a damaged part.
    Damaged,
}

impl UprivError {
    /// The open vault this work ran on has no session: it closed under the
    /// work, or core ended it with its drive.
    pub(crate) fn is_session_gone(&self) -> bool {
        matches!(self, Self::VaultNotOpen(_) | Self::VaultDriveLost)
    }
}

impl ImportBlockReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Permission => "permission",
            Self::Missing => "missing",
            Self::Unreadable => "unreadable",
            Self::Special => "special",
            Self::Link => "link",
            Self::TooLarge => "too_large",
            Self::Unsupported => "unsupported",
            Self::Locked => "locked",
            Self::Damaged => "damaged",
        }
    }
}

impl PlainDestinationReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Reserved => "reserved",
            Self::AnotherVault => "another_vault",
            Self::Occupied => "occupied",
            Self::NotAFolder => "not_a_folder",
            Self::PrivateStorage => "private_storage",
        }
    }
}
