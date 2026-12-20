//! Tempfile data folder fixtures for crate tests.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use tempfile::TempDir;

use crate::paths::DataFolder;
use crate::store::{KdfCost, VaultStorageMode};

/// Export and delete share one process-wide slot. Independent fixtures must
/// reserve it for the whole test, including assertions about concurrent work.
pub(crate) fn data_folder_job_lock() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    crate::session::lock_table(&LOCK)
}

/// 32 MiB and 1 pass: the cheapest unlock effort, for every test that only
/// needs a vault.
pub const FAST_KDF: KdfCost = KdfCost::new(32, 1).unwrap();

/// 64 MiB and 1 pass: a second effort, for the tests that change one or
/// compare two.
pub const OTHER_KDF: KdfCost = KdfCost::new(64, 1).unwrap();

pub struct VaultSpec {
    pub id: &'static str,
    pub display_name: &'static str,
    pub order: i64,
    pub storage_mode: Option<VaultStorageMode>,
}

impl VaultSpec {
    pub fn encrypted(id: &'static str, display_name: &'static str, order: i64) -> Self {
        Self {
            id,
            display_name,
            order,
            storage_mode: Some(VaultStorageMode::Encrypted),
        }
    }

    pub fn plain_text(id: &'static str, display_name: &'static str, order: i64) -> Self {
        Self {
            id,
            display_name,
            order,
            storage_mode: Some(VaultStorageMode::PlainText),
        }
    }

    fn to_toml(&self) -> String {
        let storage = match self.storage_mode {
            Some(VaultStorageMode::Encrypted) => "\n[storage]\nmode = \"encrypted\"\n".to_string(),
            Some(VaultStorageMode::PlainText) => "\n[storage]\nmode = \"plain_text\"\n".to_string(),
            None => String::new(),
        };
        format!(
            "[vault]\nid = \"{}\"\ndisplay_name = \"{}\"\norder = {}{storage}",
            self.id, self.display_name, self.order
        )
    }
}

/// Write `vaults/<id>/config.toml` under `vaults_parent` and return the vault dir.
pub fn write_vault_dir(vaults_parent: &Path, spec: &VaultSpec) -> PathBuf {
    let dir = vaults_parent.join(spec.id);
    crate::host_fs::create_dir_all(&dir).unwrap();
    crate::host_fs::write(dir.join("config.toml"), spec.to_toml()).unwrap();
    dir
}

/// Minimal discoverable data folder with the given vaults.
pub fn data_folder_with(specs: &[VaultSpec]) -> (TempDir, DataFolder) {
    let tmp = TempDir::new().unwrap();
    let root_path = tmp.path();
    let vaults_dir = root_path.join(".upriv/vaults");
    crate::host_fs::create_dir_all(&vaults_dir).unwrap();
    crate::host_fs::write(
        root_path.join(".upriv/settings.toml"),
        "[package]\nversion = 1\n",
    )
    .unwrap();
    for spec in specs {
        write_vault_dir(&vaults_dir, spec);
    }
    let root = DataFolder::discover(root_path).unwrap();
    (tmp, root)
}

/// Write `ui_path` in the open vault, making the folders above it first the
/// way the file manager does: a write refuses a folder that is not there.
pub fn write_with_folders(root: &DataFolder, vault_id: &str, ui_path: &str, bytes: &[u8]) {
    let parts: Vec<&str> = ui_path.trim_matches('/').split('/').collect();
    let mut parent = "/".to_string();
    for name in &parts[..parts.len() - 1] {
        parent = crate::vault::fs_ensure_folder(root, vault_id, &parent, name)
            .unwrap()
            .0;
    }
    crate::vault::fs_write_file(root, vault_id, ui_path, bytes).unwrap();
}

/// Whether this process reads and writes files whatever their mode, as root
/// does: a test that needs a file it cannot read or write skips that check.
#[cfg(unix)]
pub fn running_as_root() -> bool {
    // SAFETY: `geteuid` has no preconditions.
    unsafe { libc::geteuid() == 0 }
}

/// A job id no other test uses. Jobs share one process-wide registry.
pub fn test_job_id() -> String {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    format!("test-{}", NEXT.fetch_add(1, Ordering::Relaxed))
}

/// A derive's refusal for lack of RAM, for tests that need a failure that is
/// not the vault's.
pub fn short_of_ram() -> crate::error::UprivError {
    crate::error::UprivError::InsufficientRam {
        needed: 512 * 1024 * 1024,
        available: Some(256 * 1024 * 1024),
    }
}

/// The open vault `notes`, with no close backup, password `pass-word-ok`,
/// whose Overwriting mode is `mode`. Overwrites on this thread write zeros,
/// so a test can tell what an overwrite reached.
pub fn open_vault_overwriting(mode: crate::vault::DeleteMode) -> (TempDir, DataFolder) {
    crate::vault::wipe::overwrite_with_zeros();
    let (tmp, root) = data_folder_with(&[]);
    let mut config = quiet_config("notes", "Notes");
    config.security.overwrite = mode;
    crate::vault::create_vault(&root, config, b"pass-word-ok", FAST_KDF).unwrap();
    crate::vault::open_vault(&root, "notes", b"pass-word-ok").unwrap();
    (tmp, root)
}

/// An open read handle to a file, so a test can read what an overwrite left in
/// its inode bytes after its directory entry is unlinked, without adding a
/// second hard link (which the production wipe guard refuses to overwrite).
#[cfg(unix)]
#[derive(Debug)]
pub struct KeptFile(std::fs::File);

#[cfg(unix)]
impl Clone for KeptFile {
    fn clone(&self) -> Self {
        Self(self.0.try_clone().unwrap())
    }
}

#[cfg(unix)]
impl KeptFile {
    pub fn open(file: &Path) -> Self {
        Self(std::fs::File::open(file).unwrap())
    }

    pub fn read(&self) -> Vec<u8> {
        use std::os::unix::fs::FileExt;
        let len = self.0.metadata().unwrap().len() as usize;
        let mut buf = vec![0u8; len];
        let mut at = 0;
        while at < len {
            let n = self.0.read_at(&mut buf[at..], at as u64).unwrap();
            if n == 0 {
                break;
            }
            at += n;
        }
        buf.truncate(at);
        buf
    }

    pub fn same_as_path(&self, path: &Path) -> bool {
        use std::os::unix::fs::MetadataExt;
        let Ok(a) = self.0.metadata() else {
            return false;
        };
        let Ok(b) = std::fs::metadata(path) else {
            return false;
        };
        a.dev() == b.dev() && a.ino() == b.ino()
    }
}

/// Open a read handle to `file` so a test reads what an overwrite left in its
/// bytes once its name is gone, without creating an extra hard link.
#[cfg(unix)]
pub fn keep_file(file: &Path) -> KeptFile {
    KeptFile::open(file)
}

/// An item in the waiting folder of the vault at `vault_dir`, as a blob let
/// go of waits there for the overwrite of every byte: patterned bytes under
/// a fresh file id. Returns it, and an open handle to it ([`KeptFile`]) that
/// shows what the overwrite left.
#[cfg(unix)]
pub fn waiting_item(vault_dir: &Path) -> (PathBuf, KeptFile) {
    let dir = vault_dir.join(crate::paths::ERASING_DIR_NAME);
    crate::host_fs::create_dir_all(&dir).unwrap();
    let item = dir.join(format!("{}.blob", uuid::Uuid::new_v4()));
    crate::host_fs::write(&item, patterned(20_000, 7)).unwrap();
    let kept = keep_file(&item);
    (item, kept)
}

/// `len` bytes that differ for each `seed`, so no two files share a piece.
pub fn patterned(len: u64, seed: u8) -> Vec<u8> {
    (0..len)
        .map(|at| (at % 251) as u8 ^ seed.wrapping_mul(31))
        .collect()
}

/// Copy the folder `src` into `dst`, files and folders alike.
pub fn copy_dir(src: &Path, dst: &Path) {
    crate::host_fs::create_dir_all(dst).unwrap();
    for entry in crate::host_fs::read_dir(src).unwrap() {
        let entry = entry.unwrap();
        let to = dst.join(entry.file_name());
        if crate::host_fs::symlink_metadata(entry.path())
            .unwrap()
            .is_dir()
        {
            copy_dir(&entry.path(), &to);
        } else {
            crate::host_fs::write(&to, crate::host_fs::read(entry.path()).unwrap()).unwrap();
        }
    }
}

/// Every file under `dir`, by its path inside it, with its bytes. Empty when
/// `dir` is not there.
pub fn dir_bytes(dir: &Path) -> std::collections::BTreeMap<PathBuf, Vec<u8>> {
    let mut out = std::collections::BTreeMap::new();
    let mut pending = vec![dir.to_path_buf()];
    while let Some(folder) = pending.pop() {
        let Ok(entries) = crate::host_fs::read_dir(&folder) else {
            continue;
        };
        for entry in entries {
            let path = entry.unwrap().path();
            if crate::host_fs::symlink_metadata(&path).unwrap().is_dir() {
                pending.push(path);
            } else {
                let inside = path.strip_prefix(dir).unwrap().to_path_buf();
                out.insert(inside, crate::host_fs::read(&path).unwrap());
            }
        }
    }
    out
}

/// A vault config of `id` named `name`, encrypted, that writes no backup on
/// close.
pub fn quiet_config(id: &str, name: &str) -> crate::config::VaultConfig {
    let mut config: crate::config::VaultConfig = toml::from_str(&format!(
        "[vault]\nid = \"{id}\"\ndisplay_name = \"{name}\"\norder = 1\n[storage]\nmode = \"encrypted\"\n"
    ))
    .unwrap();
    config.backup.enabled = false;
    config
}

/// This device's unlocked folder rows for `config`, one per parent, the
/// first selected.
pub fn unlocked_rows(config: &mut crate::config::VaultConfig, parents: &[&Path]) {
    use crate::folder_list::{DeviceGroup, Row, Selection};
    let device = crate::device::this_device();
    let id = device.id.clone().expect("tests need this device's ID");
    let rows: Vec<Row> = parents
        .iter()
        .zip(1..)
        .map(|(parent, number)| Row {
            number,
            name: String::new(),
            path: parent.display().to_string(),
        })
        .collect();
    let next_number = rows.len() as u32 + 1;
    config.unlocked_folder.devices.0.insert(
        id,
        DeviceGroup {
            rows,
            selected: Selection::Row(1),
            next_number,
            ..DeviceGroup::for_device(device)
        },
    );
}

/// This device's backup rows for `config`, one per folder, the first selected.
pub fn backup_rows(config: &mut crate::config::VaultConfig, folders: &[&Path]) {
    use crate::folder_list::{DeviceGroup, Row, Selection};
    let device = crate::device::this_device();
    let id = device.id.clone().expect("tests need this device's ID");
    let rows: Vec<Row> = folders
        .iter()
        .zip(1..)
        .map(|(folder, number)| Row {
            number,
            name: String::new(),
            path: folder.display().to_string(),
        })
        .collect();
    let next_number = rows.len() as u32 + 1;
    config.backup.devices.0.insert(
        id,
        DeviceGroup {
            rows,
            selected: Selection::Row(1),
            next_number,
            ..DeviceGroup::for_device(device)
        },
    );
}

/// Rewrite the backup zip at `zip` so its `.upriv-meta/upriv-backup.json` says a
/// newer Upriv wrote it; every other entry stays as it is.
pub fn make_backup_too_new(zip: &Path) {
    use std::io::Write;
    let meta = ".upriv-meta/upriv-backup.json";
    let mut archive = zip::ZipArchive::new(crate::host_fs::File::open(zip).unwrap()).unwrap();
    let mut out = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    for at in 0..archive.len() {
        let entry = archive.by_index_raw(at).unwrap();
        if entry.name() == meta {
            drop(entry);
            let options = zip::write::FileOptions::default()
                .compression_method(zip::CompressionMethod::Stored);
            out.start_file(meta, options).unwrap();
            out.write_all(br#"{"format_version":2,"written_at":"2026-12-07T12:00:00.000Z"}"#)
                .unwrap();
        } else {
            out.raw_copy_file(entry).unwrap();
        }
    }
    let bytes = out.finish().unwrap().into_inner();
    drop(archive);
    crate::host_fs::write(zip, &bytes).unwrap();
}
