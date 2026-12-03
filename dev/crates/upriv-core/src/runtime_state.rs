//! `.upriv/state.json` — volatile open-session records (never `persistence.json`).
//!
//! Plaintext records are the durable part. A folder's record stays until the
//! folder is wiped, so a crash or a failed wipe keeps the vault in recovery.
//! An export's record stays until its unfinished file is gone, and an import's
//! until the new vault is complete or removed, so a later launch can clear what
//! a crash left (`vault::sweep_unfinished`).

#[allow(unused_imports)]
use crate::host_fs::HostFsQuery;
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::device::{this_device, DeviceSystem};
use crate::error::{Result, UprivError};
use crate::paths::{self, VaultRoot};

/// The only `state.json` format.
const STATE_FORMAT: u32 = 1;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RuntimeState {
    pub format_version: u32,
    #[serde(default)]
    pub vaults: BTreeMap<String, RuntimeVaultEntry>,
    /// Files a job writes outside the vault, not known to have ended.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unfinished_files: Vec<UnfinishedFileRecord>,
    /// New vaults whose create or store copy has not finished.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unfinished_imports: Vec<UnfinishedImportRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RuntimeVaultEntry {
    pub session: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mount_point: Option<String>,
    /// The device that recorded `mount_point` ([`crate::device::ThisDevice::record_key`]).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mount_device: Option<String>,
    /// Plaintext folders this vault wrote, at most one per computer.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub plain: Vec<PlainRecord>,
}

/// A plaintext folder a vault wrote on some device.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PlainRecord {
    /// The device that wrote the folder ([`crate::device::ThisDevice::record_key`]).
    pub device: String,
    /// That device's system, so a message can name the device (its system and
    /// the start of its ID) after its folder lists are gone.
    pub system: DeviceSystem,
    /// Relative to the data folder (`/` separators) when [`Self::in_data_folder`],
    /// so a data folder on a removable drive still finds it under another mount.
    pub path: String,
    pub in_data_folder: bool,
    /// The ID in the folder ID file of the `upriv-unlocked` the folder is in:
    /// it proves which drive the folder is on.
    pub folder_id: String,
    /// Also in the folder's marker. A folder without this token is never wiped.
    pub token: String,
    /// UTC time the folder was made (RFC 3339).
    pub since: String,
}

/// The job that writes an unfinished file.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum UnfinishedWork {
    /// A `.zip` of `store/` or a `.7z`.
    VaultExport,
    /// A plain-text `.zip`: readable vault files, overwritten before removal.
    PlainExport,
    BackupExport,
    DataFolderExport,
}

/// A file a job writes outside the vault, recorded before its first byte.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct UnfinishedFileRecord {
    pub work: UnfinishedWork,
    /// The vault it came from; none for the data-folder zip.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vault_id: Option<String>,
    /// The device that wrote the file ([`crate::device::ThisDevice::record_key`]).
    pub device: String,
    /// The `.upriv-part` file.
    pub path: String,
    /// The `content://` tree the file went through on a phone, where `path`
    /// exists only while that tree is mounted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tree: Option<String>,
    /// The job writing it. A record whose job still runs is not a leftover.
    pub job: String,
}

/// A vault whose create or store copy has not finished.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct UnfinishedImportRecord {
    pub vault_id: String,
    /// The device that started the create or store copy
    /// ([`crate::device::ThisDevice::record_key`]).
    pub device: String,
    /// Also written to the vault folder's creating marker. A vault without a
    /// matching marker is never deleted by the launch sweep.
    pub token: String,
}

impl PlainRecord {
    /// The record of a folder this device writes now, at `path` (relative to
    /// the data folder when `in_data_folder`).
    pub(crate) fn written_here(
        path: String,
        in_data_folder: bool,
        token: String,
        folder_id: String,
    ) -> Self {
        let device = this_device();
        Self {
            device: device.record_key(),
            system: device.system,
            path,
            in_data_folder,
            folder_id,
            token,
            since: crate::time::utc_timestamp_iso_millis(),
        }
    }

    /// A folder inside the data folder is reachable from any device that has
    /// the data folder. Any other folder only from the device that wrote it.
    pub fn reachable_here(&self) -> bool {
        self.in_data_folder || self.device == this_device().record_key()
    }

    pub fn folder(&self, root: &VaultRoot) -> std::path::PathBuf {
        if self.in_data_folder {
            self.path
                .split('/')
                .filter(|part| !part.is_empty())
                .fold(root.root().to_path_buf(), |path, part| path.join(part))
        } else {
            std::path::PathBuf::from(&self.path)
        }
    }
}

impl UnfinishedFileRecord {
    /// The record of a file this device starts writing now.
    pub(crate) fn written_here(
        work: UnfinishedWork,
        vault_id: Option<String>,
        path: String,
        tree: Option<String>,
        job: String,
    ) -> Self {
        Self {
            work,
            vault_id,
            device: this_device().record_key(),
            path,
            tree,
            job,
        }
    }
}

impl RuntimeState {
    fn closed() -> Self {
        Self {
            format_version: STATE_FORMAT,
            vaults: BTreeMap::new(),
            unfinished_files: Vec::new(),
            unfinished_imports: Vec::new(),
        }
    }
}

pub fn load_runtime_state(root: &VaultRoot) -> Result<RuntimeState> {
    with_state_lock(|| load_runtime_state_locked(root))
}

fn load_runtime_state_locked(root: &VaultRoot) -> Result<RuntimeState> {
    let path = root.state_path();
    let raw = match crate::host_fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(RuntimeState::closed());
        }
        Err(error) => return Err(error.into()),
    };
    // A write torn by a pulled drive leaves an empty file. The records are
    // volatile, and dirty-close detection also uses the lock files.
    if raw.trim().is_empty() {
        return Ok(RuntimeState::closed());
    }
    match serde_json::from_str::<RuntimeState>(&raw) {
        Ok(state) if state.format_version == STATE_FORMAT => Ok(state),
        _ => {
            let _ = paths::quarantine_corrupt_file(&path);
            crate::logging::log_event(
                crate::logging::LogLevel::Warn,
                "runtime_state_quarantined",
                &[],
            );
            Ok(RuntimeState::closed())
        }
    }
}

pub fn save_runtime_state(root: &VaultRoot, state: &RuntimeState) -> Result<()> {
    let path = root.state_path();
    if let Some(parent) = path.parent() {
        crate::host_fs::create_dir_all(parent)?;
    }
    let body =
        serde_json::to_string_pretty(state).map_err(|error| UprivError::VaultStoreInvalid {
            path: path.clone(),
            detail: format!("serialize state.json: {error}"),
        })?;
    paths::write_bytes_atomic(&path, body.as_bytes())
}

/// One read-modify-write of `state.json` at a time in this process. The file
/// is replaced whole, so a writer that panicked left it whole too.
fn with_state_lock<T>(f: impl FnOnce() -> Result<T>) -> Result<T> {
    static STATE_IO: Mutex<()> = Mutex::new(());
    let _guard = crate::session::lock_table(&STATE_IO);
    f()
}

pub fn mark_session_open(
    root: &VaultRoot,
    vault_id: &str,
    mount_point: Option<String>,
) -> Result<()> {
    with_state_lock(|| mark_session_open_locked(root, vault_id, mount_point))
}

fn mark_session_open_locked(
    root: &VaultRoot,
    vault_id: &str,
    mount_point: Option<String>,
) -> Result<()> {
    let mut state = load_runtime_state_locked(root)?;
    let plain = state
        .vaults
        .remove(vault_id)
        .map(|entry| entry.plain)
        .unwrap_or_default();
    let mount_device = mount_point.as_ref().map(|_| this_device().record_key());
    state.vaults.insert(
        vault_id.to_string(),
        RuntimeVaultEntry {
            session: "open".into(),
            mount_point,
            mount_device,
            plain,
        },
    );
    save_runtime_state(root, &state)
}

pub fn mark_session_closed(root: &VaultRoot, vault_id: &str) -> Result<()> {
    with_state_lock(|| mark_session_closed_locked(root, vault_id))
}

/// Return `entry.mount_point` only when it belongs to this device and sits
/// directly inside an `upriv-unlocked` container that carries a valid Upriv
/// folder ID file, so a synced or tampered `state.json` cannot point
/// `force_unmount` / `remove_dir` at an arbitrary directory.
///
/// Never calls `stat` on the leaf path itself: a dead FUSE mount returns
/// `ENOTCONN` from `stat`.
fn mount_leaf_on_this_device(entry: &RuntimeVaultEntry) -> Option<&Path> {
    let mount = entry.mount_point.as_deref()?;
    if entry.mount_device.as_deref() != Some(this_device().record_key().as_str()) {
        return None;
    }
    let path = Path::new(mount);
    if !path.is_absolute()
        || path
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
        || !matches!(
            path.components().next_back(),
            Some(std::path::Component::Normal(_))
        )
    {
        return None;
    }
    let parent = path.parent()?;
    if !crate::folder_list::names_folder(parent, crate::folder_list::UNLOCKED_CONTAINER) {
        return None;
    }
    if !crate::host_fs::symlink_metadata(parent)
        .is_ok_and(|meta| !meta.file_type().is_symlink() && meta.is_dir())
    {
        return None;
    }
    if !crate::folder_list::unlocked::container_id(parent).is_ok_and(|id| id.is_some()) {
        return None;
    }
    Some(path)
}

/// Unmount and remove the mount directory recorded for `vault_id`.
///
/// Does not change `state.json`. Call this before `mark_session_open` replaces
/// the record, so a leftover FUSE leaf is gone before a new mount is attached.
pub fn release_recorded_mount(root: &VaultRoot, vault_id: &str) {
    let Ok(state) = load_runtime_state(root) else {
        return;
    };
    let Some(entry) = state.vaults.get(vault_id) else {
        return;
    };
    let Some(path) = mount_leaf_on_this_device(entry) else {
        return;
    };
    // `remove_dir` stats the path. On a dead FUSE leaf that stat is the
    // "Transport endpoint is not connected" dialog, so only remove after detach.
    if crate::mount::force_unmount(path).is_ok() {
        // Already unmounted (a reboot) returns success without a wipe. The
        // path was this vault's folder, so drop its previews either way.
        crate::mount::purge_folder_thumbnails(path);
        crate::vault::purge_recent_async(path);
        let _ = crate::host_fs::remove_dir(path);
    }
}

/// The session is over. A plaintext record outlives it, so its entry stays.
fn mark_session_closed_locked(root: &VaultRoot, vault_id: &str) -> Result<()> {
    let mut state = load_runtime_state_locked(root)?;
    let keep_plain = state
        .vaults
        .get(vault_id)
        .is_some_and(|entry| !entry.plain.is_empty());
    if keep_plain {
        if let Some(entry) = state.vaults.get_mut(vault_id) {
            entry.session = "closed".into();
            entry.mount_point = None;
            entry.mount_device = None;
        }
    } else {
        state.vaults.remove(vault_id);
    }
    save_runtime_state(root, &state)
}

/// Record a plaintext folder before any of it is written. The vault's session
/// must already be recorded as open.
pub(crate) fn add_plain_record(
    root: &VaultRoot,
    vault_id: &str,
    record: PlainRecord,
) -> Result<()> {
    with_state_lock(|| {
        let mut state = load_runtime_state_locked(root)?;
        let entry = state
            .vaults
            .get_mut(vault_id)
            .ok_or_else(|| UprivError::VaultNotOpen(vault_id.to_string()))?;
        entry.plain.retain(|item| item.token != record.token);
        entry.plain.push(record);
        save_runtime_state(root, &state)
    })
}

/// Record a plaintext folder found on disk without a record, for a vault
/// that is not open. Its entry is made when missing.
pub(crate) fn adopt_plain_record(
    root: &VaultRoot,
    vault_id: &str,
    record: PlainRecord,
) -> Result<()> {
    with_state_lock(|| {
        let mut state = load_runtime_state_locked(root)?;
        let entry = state
            .vaults
            .entry(vault_id.to_string())
            .or_insert_with(|| RuntimeVaultEntry {
                session: "closed".into(),
                mount_point: None,
                mount_device: None,
                plain: Vec::new(),
            });
        if entry.plain.iter().any(|item| item.token == record.token) {
            return Ok(());
        }
        entry.plain.push(record);
        save_runtime_state(root, &state)
    })
}

/// Forget one plaintext folder after it was wiped. An entry with no session
/// and no other folder goes away.
pub(crate) fn remove_plain_record(root: &VaultRoot, vault_id: &str, token: &str) -> Result<()> {
    with_state_lock(|| {
        let mut state = load_runtime_state_locked(root)?;
        let Some(entry) = state.vaults.get_mut(vault_id) else {
            return Ok(());
        };
        entry.plain.retain(|item| item.token != token);
        if entry.plain.is_empty() && entry.session != "open" {
            state.vaults.remove(vault_id);
        }
        save_runtime_state(root, &state)
    })
}

/// The record `token` of `vault_id` becomes this device's: its folder was
/// found here with its marker.
pub(crate) fn follow_plain_record(root: &VaultRoot, vault_id: &str, token: &str) -> Result<()> {
    with_state_lock(|| {
        let mut state = load_runtime_state_locked(root)?;
        let Some(entry) = state.vaults.get_mut(vault_id) else {
            return Ok(());
        };
        let device = this_device();
        for record in entry
            .plain
            .iter_mut()
            .filter(|record| record.token == token)
        {
            record.device = device.record_key();
            record.system = device.system;
        }
        save_runtime_state(root, &state)
    })
}

/// Plaintext folders recorded for `vault_id`, from every computer.
pub(crate) fn plain_records(root: &VaultRoot, vault_id: &str) -> Result<Vec<PlainRecord>> {
    Ok(load_runtime_state(root)?
        .vaults
        .remove(vault_id)
        .map(|entry| entry.plain)
        .unwrap_or_default())
}

/// The plaintext folder this device can reach, if one is recorded.
pub(crate) fn reachable_plain_record(
    root: &VaultRoot,
    vault_id: &str,
) -> Result<Option<PlainRecord>> {
    Ok(plain_records(root, vault_id)?
        .into_iter()
        .find(PlainRecord::reachable_here))
}

/// Record a file before any of it is written.
pub(crate) fn add_unfinished_file(root: &VaultRoot, record: UnfinishedFileRecord) -> Result<()> {
    with_state_lock(|| {
        let mut state = load_runtime_state_locked(root)?;
        state
            .unfinished_files
            .retain(|item| item.path != record.path);
        state.unfinished_files.push(record);
        save_runtime_state(root, &state)
    })
}

/// Forget a file once it is gone or complete.
pub(crate) fn remove_unfinished_file(root: &VaultRoot, path: &str) -> Result<()> {
    with_state_lock(|| {
        let mut state = load_runtime_state_locked(root)?;
        let before = state.unfinished_files.len();
        state.unfinished_files.retain(|item| item.path != path);
        if state.unfinished_files.len() != before {
            save_runtime_state(root, &state)?;
        }
        Ok(())
    })
}

/// Unfinished files this device recorded.
pub(crate) fn unfinished_files_here(root: &VaultRoot) -> Result<Vec<UnfinishedFileRecord>> {
    let here = this_device().record_key();
    let mut records = load_runtime_state(root)?.unfinished_files;
    records.retain(|record| record.device == here);
    Ok(records)
}

/// Record a new vault before a create or store copy fills its folder.
pub(crate) fn add_unfinished_import(root: &VaultRoot, vault_id: &str, token: &str) -> Result<()> {
    let record = UnfinishedImportRecord {
        vault_id: vault_id.to_string(),
        device: this_device().record_key(),
        token: token.to_string(),
    };
    with_state_lock(|| {
        let mut state = load_runtime_state_locked(root)?;
        state
            .unfinished_imports
            .retain(|existing| existing.vault_id != vault_id);
        state.unfinished_imports.push(record.clone());
        save_runtime_state(root, &state)
    })
}

/// Forget an import once its vault is complete or removed.
pub(crate) fn remove_unfinished_import(root: &VaultRoot, vault_id: &str) -> Result<()> {
    with_state_lock(|| {
        let mut state = load_runtime_state_locked(root)?;
        let before = state.unfinished_imports.len();
        state
            .unfinished_imports
            .retain(|record| record.vault_id != vault_id);
        if state.unfinished_imports.len() != before {
            save_runtime_state(root, &state)?;
        }
        Ok(())
    })
}

/// Unfinished creates and store copies this device recorded.
pub(crate) fn unfinished_imports_here(root: &VaultRoot) -> Result<Vec<UnfinishedImportRecord>> {
    let here = this_device().record_key();
    let mut records = load_runtime_state(root)?.unfinished_imports;
    records.retain(|record| record.device == here);
    Ok(records)
}

/// The creating token recorded for `vault_id`, when a create or store copy has
/// not finished. A `state.json` that does not read holds no record.
pub(crate) fn unfinished_import_token(root: &VaultRoot, vault_id: &str) -> Option<String> {
    load_runtime_state(root).ok().and_then(|state| {
        state
            .unfinished_imports
            .into_iter()
            .find(|record| record.vault_id == vault_id)
            .map(|record| record.token)
    })
}

/// Drop every record of a deleted vault.
pub(crate) fn forget_vault(root: &VaultRoot, vault_id: &str) -> Result<()> {
    with_state_lock(|| {
        let mut state = load_runtime_state_locked(root)?;
        if state.vaults.remove(vault_id).is_some() {
            save_runtime_state(root, &state)?;
        }
        Ok(())
    })
}

/// Carry every record of the vault `from` over to `to`: its folder took that
/// id outside Upriv. An id that already has records keeps its own.
pub(crate) fn move_vault_records(root: &VaultRoot, from: &str, to: &str) -> Result<()> {
    with_state_lock(|| {
        let mut state = load_runtime_state_locked(root)?;
        if state.vaults.contains_key(to) {
            return Ok(());
        }
        let Some(entry) = state.vaults.remove(from) else {
            return Ok(());
        };
        state.vaults.insert(to.to_string(), entry);
        save_runtime_state(root, &state)
    })
}

/// True when this process holds the session or a live lock still owns the vault.
pub(crate) fn vault_is_live(root: &VaultRoot, id: &str) -> bool {
    if let Ok(dir) = root.vault_dir(id) {
        if crate::session::is_vault_open_at(&dir) {
            return true;
        }
    }
    match root.runtime_lock_path(id) {
        Ok(lock_path) => crate::lockfile::lock_held_by_live_process(&lock_path),
        Err(_) => false,
    }
}

/// True while another process holds the lock of the vault `id`: with one
/// Upriv running, the core of an app that went away, still closing that
/// vault. A session of this process, open or closing, holds the lock itself,
/// so then no other process can. An id with no lock path has no holder.
pub fn vault_held_elsewhere(root: &VaultRoot, id: &str) -> bool {
    if let Ok(dir) = root.vault_dir(id) {
        if crate::session::is_vault_open_at(&dir) || crate::session::is_vault_closing_at(&dir) {
            return false;
        }
    }
    root.runtime_lock_path(id)
        .is_ok_and(|lock_path| crate::lockfile::lock_held_elsewhere(&lock_path))
}

/// [`UprivError::VaultLocked`] while [`vault_held_elsewhere`]: work on that
/// vault's folder waits until the previous session has closed it.
pub(crate) fn refuse_if_held_elsewhere(root: &VaultRoot, id: &str) -> Result<()> {
    if vault_held_elsewhere(root, id) {
        return Err(UprivError::VaultLocked(root.runtime_lock_path(id)?));
    }
    Ok(())
}

/// Vault ids that need recovery and are not live in this process or behind a
/// live lock: a session recorded as open (a crash), or a plaintext folder this
/// device can reach that was never wiped.
pub fn dirty_close_ids(root: &VaultRoot) -> Result<Vec<String>> {
    let state = load_runtime_state(root)?;
    let mut dirty = Vec::new();
    for (id, entry) in state.vaults {
        let leftover = entry.plain.iter().any(PlainRecord::reachable_here);
        if entry.session != "open" && !leftover {
            continue;
        }
        if vault_is_live(root, &id) {
            continue;
        }
        dirty.push(id);
    }
    Ok(dirty)
}

/// Clear a dirty-close record once a leftover plaintext folder was wiped: the
/// store was saved after every change, so the crash left nothing else to
/// decide. Other plaintext records stay; only a wipe of that folder removes one.
pub(crate) fn acknowledge_dirty_close(root: &VaultRoot, vault_id: &str) -> Result<()> {
    mark_session_closed(root, vault_id)
}

pub fn sweep_stale_mount_leaves(root: &VaultRoot) -> Result<Vec<String>> {
    let state = load_runtime_state(root)?;
    let mut swept = Vec::new();
    for (id, entry) in &state.vaults {
        let Some(path) = mount_leaf_on_this_device(entry) else {
            continue;
        };
        if vault_is_live(root, id) {
            continue;
        }
        match crate::mount::force_unmount(path) {
            Ok(()) => {
                // A leftover that is no longer in the mount table still has
                // previews. Unmount itself only wipes when it detaches a leaf.
                crate::mount::purge_folder_thumbnails(path);
                crate::vault::purge_recent_async(path);
                let _ = crate::host_fs::remove_dir(path);
                swept.push(id.clone());
            }
            Err(_) => {
                // Do not stat the path. A dead FUSE mount returns ENOTCONN
                // from `stat`, and that is the desktop error dialog.
            }
        }
    }
    Ok(swept)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[allow(unused_imports)]
    use crate::host_fs::HostFsQuery;
    use crate::store::KdfUnlockPreset;
    use crate::test_support::vault_root_with;
    use crate::vault::{close_vault, create_vault, open_vault};

    fn sample_config(id: &str, name: &str) -> crate::config::VaultConfig {
        toml::from_str(&format!(
            r#"
[vault]
id = "{id}"
display_name = "{name}"
order = 1
[storage]
mode = "encrypted_dir"
"#
        ))
        .expect("config")
    }

    #[test]
    fn sweep_leaves_mount_dir_while_session_is_open() {
        let (_tmp, root) = vault_root_with(&[]);
        create_vault(
            &root,
            sample_config("notes", "Notes"),
            b"pass-word-ok",
            KdfUnlockPreset::M32,
        )
        .unwrap();
        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        let mount = root.root().join("live-mount");
        crate::host_fs::create_dir(&mount).unwrap();
        mark_session_open(&root, "notes", Some(mount.display().to_string())).unwrap();
        let swept = sweep_stale_mount_leaves(&root).unwrap();
        assert!(swept.is_empty());
        assert!(mount.host_is_dir());
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn empty_state_file_reads_as_no_open_sessions() {
        let (_tmp, root) = vault_root_with(&[]);
        crate::host_fs::write(root.state_path(), b"").unwrap();
        assert!(load_runtime_state(&root).unwrap().vaults.is_empty());
        mark_session_open(&root, "notes", None).unwrap();
        assert!(load_runtime_state(&root)
            .unwrap()
            .vaults
            .contains_key("notes"));
    }

    #[test]
    fn corrupt_state_file_is_quarantined_and_does_not_block_vault_open() {
        let (_tmp, root) = vault_root_with(&[]);
        create_vault(
            &root,
            sample_config("notes", "Notes"),
            b"pass-word-ok",
            KdfUnlockPreset::M32,
        )
        .unwrap();
        crate::host_fs::write(root.state_path(), b"{not json").unwrap();

        assert!(load_runtime_state(&root).unwrap().vaults.is_empty());
        let quarantined: Vec<_> = std::fs::read_dir(root.upriv_dir())
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| {
                e.file_name()
                    .to_str()
                    .is_some_and(|n| n.starts_with("state.json.corrupt."))
            })
            .collect();
        assert_eq!(quarantined.len(), 1);
        assert_eq!(std::fs::read(quarantined[0].path()).unwrap(), b"{not json");

        open_vault(&root, "notes", b"pass-word-ok").unwrap();
        close_vault(&root, "notes").unwrap();
    }

    #[test]
    fn state_file_of_unknown_format_is_quarantined() {
        let (_tmp, root) = vault_root_with(&[]);
        for body in [r#"{"format_version":2,"vaults":{}}"#, r#"{"vaults":{}}"#] {
            crate::host_fs::write(root.state_path(), body.as_bytes()).unwrap();
            assert!(load_runtime_state(&root).unwrap().vaults.is_empty());
            assert!(!root.state_path().host_exists());
        }
    }

    #[test]
    fn sweep_removes_mount_dir_when_session_and_lock_are_gone() {
        let (_tmp, root) = vault_root_with(&[]);
        let container = root.root().join(crate::folder_list::UNLOCKED_CONTAINER);
        crate::folder_list::unlocked::ensure_container(&container).unwrap();
        let mount = container.join("stale-mount");
        crate::host_fs::create_dir(&mount).unwrap();
        mark_session_open(&root, "notes", Some(mount.display().to_string())).unwrap();
        let swept = sweep_stale_mount_leaves(&root).unwrap();
        assert_eq!(swept, ["notes"]);
        assert!(!mount.host_exists());
    }

    #[test]
    fn sweep_refuses_arbitrary_directory_outside_unlocked_container() {
        let (_tmp, root) = vault_root_with(&[]);
        let victim = root.root().join("arbitrary-dir");
        crate::host_fs::create_dir(&victim).unwrap();
        mark_session_open(&root, "notes", Some(victim.display().to_string())).unwrap();
        let swept = sweep_stale_mount_leaves(&root).unwrap();
        assert!(swept.is_empty());
        assert!(victim.host_is_dir());

        // Even a folder named `upriv-unlocked` without Upriv's folder ID file
        // is refused.
        let fake_container = root.root().join(crate::folder_list::UNLOCKED_CONTAINER);
        crate::host_fs::create_dir(&fake_container).unwrap();
        let fake_leaf = fake_container.join("notes");
        crate::host_fs::create_dir(&fake_leaf).unwrap();
        mark_session_open(&root, "notes", Some(fake_leaf.display().to_string())).unwrap();
        let swept = sweep_stale_mount_leaves(&root).unwrap();
        assert!(swept.is_empty());
        assert!(fake_leaf.host_is_dir());
    }

    #[test]
    fn sweep_refuses_mount_recorded_by_another_device() {
        let (_tmp, root) = vault_root_with(&[]);
        let container = root.root().join(crate::folder_list::UNLOCKED_CONTAINER);
        crate::folder_list::unlocked::ensure_container(&container).unwrap();
        let mount = container.join("other-device-mount");
        crate::host_fs::create_dir(&mount).unwrap();

        let mut state = load_runtime_state(&root).unwrap();
        state.vaults.insert(
            "notes".into(),
            RuntimeVaultEntry {
                session: "open".into(),
                mount_point: Some(mount.display().to_string()),
                mount_device: Some("other-device-id".into()),
                plain: Vec::new(),
            },
        );
        save_runtime_state(&root, &state).unwrap();

        let swept = sweep_stale_mount_leaves(&root).unwrap();
        assert!(swept.is_empty());
        assert!(mount.host_is_dir());
    }
}
