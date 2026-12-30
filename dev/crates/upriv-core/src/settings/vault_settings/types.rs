//! Per-vault `vaults/<id>/vault_settings.toml` types (aligned with TS `VaultSettings`).

use serde::{Deserialize, Serialize};

use crate::folder_list::backup::VaultBackupChoice;
use crate::folder_list::unlocked::VaultUnlockedFolder;
use crate::folder_list::DeviceGroups;
use crate::store::{VaultStorage, VaultStorageMode};
use crate::vault::DeleteMode;

/// `[backup] retention`. The default is a new vault's; a file that does not
/// say it, or how many to keep, reads as `KeepAll`
/// (`VaultSettings::prepare`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum VaultBackupRetention {
    #[default]
    KeepLast,
    KeepAll,
}

/// `[seven_zip] compression`: how much a `.7z` export compresses its files.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum SevenZipCompression {
    /// Stored: the files are encrypted as they are.
    #[default]
    None,
    Low,
    Medium,
    High,
}

impl SevenZipCompression {
    /// The LZMA2 preset of this choice, or `None` for stored.
    pub(crate) fn lzma_preset(self) -> Option<u8> {
        match self {
            Self::None => None,
            Self::Low => Some(1),
            Self::Medium => Some(5),
            Self::High => Some(9),
        }
    }
}

/// `[vault]` identity section. A missing or empty `id` reads as the vault
/// folder's name, and a missing `display_name` as the name the vault's last
/// close recorded, or else its id ([`super::load_vault_settings`]).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct VaultIdentitySection {
    pub id: String,
    pub display_name: String,
    #[serde(default)]
    pub order: i64,
    #[serde(default)]
    pub hidden: bool,
}

/// `[backup]`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VaultBackupSection {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub retention: VaultBackupRetention,
    #[serde(default = "default_keep_last")]
    pub keep_last: u32,
    /// Close skips a new zip when vault files match this device's last backup
    /// or the newest one in the folder in use. `.upriv-workspace.json` is not
    /// a change. `false` writes a zip on every close.
    #[serde(default = "default_true")]
    pub skip_unchanged: bool,
    /// With `skip_unchanged`: files that did not change still get a zip while
    /// no backup in the folder in use, a close's or a save, holds the vault as
    /// it is (the store was rewritten since, or the zips that hold it are in
    /// another folder or gone). `false` skips every close of unchanged files.
    #[serde(default = "default_true")]
    pub keep_current: bool,
    /// The vault's backup folder list, per device.
    #[serde(default, skip_serializing_if = "DeviceGroups::is_empty")]
    pub devices: DeviceGroups<VaultBackupChoice>,
}

impl Default for VaultBackupSection {
    fn default() -> Self {
        Self {
            enabled: true,
            retention: VaultBackupRetention::KeepLast,
            keep_last: default_keep_last(),
            skip_unchanged: true,
            keep_current: true,
            devices: DeviceGroups::default(),
        }
    }
}

/// `[security]`. How what an open vault lets go of leaves the disk, and
/// whether its files' sizes show.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VaultSecuritySection {
    /// Overwriting: how a blob the open vault lets go of leaves the disk (a
    /// deleted or replaced file, the old blob a compaction replaces, Unclaimed
    /// data deleted for good), read each time one goes. Absent or unknown
    /// reads as `keys`.
    #[serde(default)]
    pub overwrite: DeleteMode,
    /// Hide file sizes: every blob, record, and index file of the vault is
    /// rounded to a Padmé length, so no file's exact size shows. Read when
    /// the vault opens, or a job on the closed vault starts. Absent reads as
    /// on.
    #[serde(default = "default_true")]
    pub hide_sizes: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub password_changed_at: Option<String>,
}

impl Default for VaultSecuritySection {
    fn default() -> Self {
        Self {
            overwrite: DeleteMode::default(),
            hide_sizes: true,
            password_changed_at: None,
        }
    }
}

/// Settings control and the idle clock share this range.
pub const IDLE_MINUTES_MIN: u32 = 1;
pub const IDLE_MINUTES_MAX: u32 = 1440;

pub(crate) fn clamp_idle_minutes(minutes: u32) -> u32 {
    minutes.clamp(IDLE_MINUTES_MIN, IDLE_MINUTES_MAX)
}

/// `[auto_close]`. Minutes without activity inside Upriv before this vault closes.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VaultAutoCloseSection {
    #[serde(default)]
    pub enabled: bool,
    /// Load and save clamp this to [`IDLE_MINUTES_MIN`]..=[`IDLE_MINUTES_MAX`].
    #[serde(default = "default_idle_minutes")]
    pub idle_minutes: u32,
    #[serde(default)]
    pub when_busy: AutoCloseWhenBusy,
}

/// What auto-close does when its time is up while work keeps the vault open
/// (a file importing into the file manager).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AutoCloseWhenBusy {
    /// Close as soon as nothing keeps the vault open. New work may still start.
    #[default]
    Wait,
    /// Stop that work and close on time.
    Close,
}

impl Default for VaultAutoCloseSection {
    fn default() -> Self {
        Self {
            enabled: false,
            idle_minutes: 15,
            when_busy: AutoCloseWhenBusy::Wait,
        }
    }
}

/// Settings control and the clipboard timer share this range.
pub const CLIPBOARD_CLEAR_MINUTES_MIN: u32 = 1;
pub const CLIPBOARD_CLEAR_MINUTES_MAX: u32 = 1440;
pub const DEFAULT_CLIPBOARD_CLEAR_MINUTES: u32 = 2;

pub(crate) fn clamp_clipboard_clear_minutes(minutes: u32) -> u32 {
    minutes.clamp(CLIPBOARD_CLEAR_MINUTES_MIN, CLIPBOARD_CLEAR_MINUTES_MAX)
}

/// `[clipboard]`. Timed clearing of copies made in this vault's file manager.
/// Closing the vault always clears its copy when still on the clipboard.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VaultClipboardSection {
    /// Clear a copy after [`Self::clear_minutes`]. Default true.
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// Load and save clamp this to [`CLIPBOARD_CLEAR_MINUTES_MIN`]..=[`CLIPBOARD_CLEAR_MINUTES_MAX`].
    #[serde(default = "default_clipboard_clear_minutes")]
    pub clear_minutes: u32,
}

impl Default for VaultClipboardSection {
    fn default() -> Self {
        Self {
            enabled: true,
            clear_minutes: DEFAULT_CLIPBOARD_CLEAR_MINUTES,
        }
    }
}

/// `[file_manager]`. In-app file manager choices for this vault.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VaultFileManagerSection {
    /// Ask before deleting a file or folder. Default true.
    #[serde(default = "default_true")]
    pub confirm_delete: bool,
    /// Ask before opening suspicious external links in this vault.
    #[serde(default = "default_true")]
    pub confirm_suspicious_links: bool,
}

impl Default for VaultFileManagerSection {
    fn default() -> Self {
        Self {
            confirm_delete: true,
            confirm_suspicious_links: true,
        }
    }
}

/// `[seven_zip]`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VaultSevenZipSection {
    #[serde(default = "default_true")]
    pub encrypt_file_names: bool,
    #[serde(default)]
    pub compression: SevenZipCompression,
}

impl Default for VaultSevenZipSection {
    fn default() -> Self {
        Self {
            encrypt_file_names: true,
            compression: SevenZipCompression::None,
        }
    }
}

fn default_true() -> bool {
    true
}

fn default_keep_last() -> u32 {
    2
}

fn default_idle_minutes() -> u32 {
    15
}

fn default_clipboard_clear_minutes() -> u32 {
    DEFAULT_CLIPBOARD_CLEAR_MINUTES
}

/// Full vault `vault_settings.toml` model, aligned with TS `VaultSettings`: a
/// section either side leaves out is lost at the next save. `[kdf]` stays
/// out: the unlock cost lives in `vault.header`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VaultSettings {
    #[serde(default)]
    pub vault: VaultIdentitySection,
    /// The copy of the sealed storage value ([`VaultStorage`]): it shows the
    /// mode before the password and decides nothing alone. Only the create,
    /// an import, the Storage change, a reset at open, and the rebuild write
    /// it; a missing or unknown `[storage]` reads as the default.
    #[serde(default)]
    pub storage: VaultStorage,
    #[serde(default)]
    pub unlocked_folder: VaultUnlockedFolder,
    #[serde(default)]
    pub backup: VaultBackupSection,
    #[serde(default)]
    pub security: VaultSecuritySection,
    #[serde(default)]
    pub auto_close: VaultAutoCloseSection,
    #[serde(default)]
    pub clipboard: VaultClipboardSection,
    #[serde(default)]
    pub file_manager: VaultFileManagerSection,
    #[serde(default)]
    pub seven_zip: VaultSevenZipSection,
    /// Present while the vault is being deleted, or a delete of it did not
    /// finish. Only the delete writes it, and it leaves with `vault_settings.toml`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deleting: Option<VaultDeletingSection>,
    /// Present while an import fills the vault. The create of an import
    /// writes it and the import removes it once every file is in, so one an
    /// error after files got in, a quit, or a crash cut off keeps it: the
    /// vault is in recovery until the person keeps what got in (an unlock)
    /// or deletes it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub importing: Option<VaultImportingSection>,
}

/// `[deleting]`: a delete of this vault started (`vault_delete`), with the
/// choice it goes on with until it ends. The key holds the mark whatever its
/// value says: a value that does not read takes its default.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct VaultDeletingSection {
    /// The backups outside the data folder go too. Absent reads as `false`,
    /// which leaves them for the person.
    pub outside_backups: bool,
    /// How the files go, in the values of `[security] overwrite`. Absent or
    /// unknown reads as `keys`.
    pub overwrite: DeleteMode,
    /// The vault's content identity when the delete began, read without the
    /// password ([`crate::store::vault_identity`]): only zips that hold it
    /// are its backups in `upriv-backups/<id>/`, also once its header is
    /// gone. Absent, or a value that does not read, is read again from the
    /// store; a vault with none anywhere takes every backup there.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub identity: Option<uuid::Uuid>,
}

/// `[importing]`: an import fills this vault and has not finished. The key
/// holds the mark whatever its value says.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct VaultImportingSection {
    /// When the import began (UTC, RFC 3339).
    pub started_at: String,
}

impl VaultImportingSection {
    /// The mark of an import that begins now.
    pub fn begun_now() -> Self {
        Self {
            started_at: crate::time::utc_timestamp_iso_millis(),
        }
    }
}

impl VaultSettings {
    pub fn id(&self) -> &str {
        &self.vault.id
    }

    pub fn display_name(&self) -> &str {
        &self.vault.display_name
    }

    pub fn storage_mode(&self) -> VaultStorageMode {
        self.storage.mode
    }
}
