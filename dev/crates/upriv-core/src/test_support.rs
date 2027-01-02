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

/// Write `vaults/<id>/vault_settings.toml` under `vaults_parent` and return the vault dir.
pub fn write_vault_dir(vaults_parent: &Path, spec: &VaultSpec) -> PathBuf {
    let dir = vaults_parent.join(spec.id);
    crate::host_fs::create_dir_all(&dir).unwrap();
    crate::host_fs::write(dir.join("vault_settings.toml"), spec.to_toml()).unwrap();
    dir
}

/// A temporary folder whose path is the exact one a row's folder is held by
/// ([`crate::host_fs::exact_path`]), for a test that compares the two.
pub fn exact_tempdir() -> TempDir {
    tempfile::tempdir_in(crate::host_fs::exact_path(&std::env::temp_dir())).unwrap()
}

/// Minimal discoverable data folder with the given vaults.
pub fn data_folder_with(specs: &[VaultSpec]) -> (TempDir, DataFolder) {
    let tmp = TempDir::new().unwrap();
    let root_path = tmp.path();
    let vaults_dir = root_path.join(".upriv/vaults");
    crate::host_fs::create_dir_all(&vaults_dir).unwrap();
    crate::host_fs::write(
        root_path.join(".upriv/app_settings.toml"),
        "[package]\nversion = 1\n",
    )
    .unwrap();
    for spec in specs {
        write_vault_dir(&vaults_dir, spec);
    }
    let root = DataFolder::discover(root_path).unwrap();
    (tmp, root)
}

/// How the vault `id` lists: its row's session, `unclean_close` for a closed
/// one Upriv did not lock the last time, and `None` for a closed one it did.
pub fn listed_session(root: &DataFolder, id: &str) -> Option<&'static str> {
    let row = crate::vault::vault_list_item(root, id).unwrap();
    assert!(!row.unclean_close || row.session.is_none());
    row.session.or(row.unclean_close.then_some("unclean_close"))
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

/// Save `lists` of the closed vault `vault_id`, its other settings as they
/// are. An unlock in a test that runs beside this one does not refuse it.
pub fn save_vault_lists(
    root: &DataFolder,
    vault_id: &str,
    lists: &crate::settings::VaultListChanges,
) -> crate::error::Result<crate::settings::ListsSaved> {
    let vault_dir = root.vault_dir(vault_id)?;
    assert!(!crate::session::is_vault_open_at(&vault_dir));
    let settings = crate::settings::load_vault_settings(&vault_dir)?;
    crate::session::overlooking_unlocks(|| {
        crate::settings::save_vault_settings_checked(root, vault_id, &settings, lists)
    })
}

/// The `upriv-unlocked` at `upriv_folder` as an unlock makes it. Returns its
/// ID.
pub fn made_upriv_unlocked(upriv_folder: &Path) -> String {
    use crate::folder_list::folder_file::{folder_id, Kept};
    crate::folder_list::unlocked::ensure_upriv_folder(upriv_folder, Kept::default()).unwrap();
    folder_id(upriv_folder).unwrap().unwrap()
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
    let mut settings = quiet_settings("notes", "Notes");
    settings.security.overwrite = mode;
    crate::vault::create_vault(&root, settings, b"pass-word-ok", FAST_KDF).unwrap();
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
            crate::host_fs::write(&to, bytes_of(&entry.path())).unwrap();
        }
    }
}

/// What the file at `path` holds. Empty for the lock of an open vault on
/// Windows, where nobody reads the byte it holds.
fn bytes_of(path: &Path) -> Vec<u8> {
    const ERROR_LOCK_VIOLATION: i32 = 33;
    match crate::host_fs::read(path) {
        Err(error) if cfg!(windows) && error.raw_os_error() == Some(ERROR_LOCK_VIOLATION) => {
            Vec::new()
        }
        read => read.unwrap(),
    }
}

/// Make the junction `link`, which leads to the folder `target`.
#[cfg(windows)]
pub fn make_junction(link: &Path, target: &Path) {
    let made = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .args([link, target])
        .output()
        .unwrap();
    assert!(made.status.success(), "{made:?}");
}

/// Every file under `dir`, by its path inside it, with its bytes. A link to a
/// folder is passed over. Empty when `dir` is not there.
pub fn dir_bytes(dir: &Path) -> std::collections::BTreeMap<PathBuf, Vec<u8>> {
    let mut out = std::collections::BTreeMap::new();
    let mut pending = vec![dir.to_path_buf()];
    while let Some(folder) = pending.pop() {
        let Ok(entries) = crate::host_fs::read_dir(&folder) else {
            continue;
        };
        for entry in entries {
            let path = entry.unwrap().path();
            let kind = crate::host_fs::symlink_metadata(&path).unwrap();
            if kind.is_dir() {
                pending.push(path);
            } else if !(kind.is_symlink() && path.is_dir()) {
                let inside = path.strip_prefix(dir).unwrap().to_path_buf();
                out.insert(inside, bytes_of(&path));
            }
        }
    }
    out
}

/// The settings of the vault `id` named `name`, encrypted, that writes no
/// backup on close.
pub fn quiet_settings(id: &str, name: &str) -> crate::settings::VaultSettings {
    let mut settings: crate::settings::VaultSettings = toml::from_str(&format!(
        "[vault]\nid = \"{id}\"\ndisplay_name = \"{name}\"\norder = 1\n[storage]\nmode = \"encrypted\"\n"
    ))
    .unwrap();
    settings.backup.enabled = false;
    settings
}

/// This device's unlocked folder rows for `settings`, one per parent, first to
/// last.
pub fn unlocked_rows(settings: &mut crate::settings::VaultSettings, parents: &[&Path]) {
    let group = crate::folder_list::DeviceGroup::with_rows(parents);
    settings.unlocked_folder.devices.set_here(group);
}

/// This device's backup rows for `settings`, one per folder, first to last.
pub fn backup_rows(settings: &mut crate::settings::VaultSettings, folders: &[&Path]) {
    let group = crate::folder_list::DeviceGroup::with_rows(folders);
    settings.backup.devices.set_here(group);
}

/// The paths of the files the open vault `vault_id` holds, as a person sees
/// them, sorted.
pub fn open_vault_files(root: &DataFolder, vault_id: &str) -> Vec<String> {
    let vault_dir = root.vault_dir(vault_id).unwrap();
    let mut files = crate::session::with_open_session(&vault_dir, |session| {
        let nodes = session.index.nodes().iter();
        Ok(nodes
            .filter(|node| node.as_file().is_some())
            .filter(|node| !crate::store::is_reserved_logical(&node.path))
            .map(|node| node.path.clone())
            .collect::<Vec<_>>())
    })
    .unwrap();
    files.sort();
    files
}

/// Wait until the open vault `vault_id` holds `count` files. An import puts
/// the files it writes in the vault on a thread of its own, so a test that
/// ends one part way waits here for the files it expects.
pub fn wait_for_files(root: &DataFolder, vault_id: &str, count: usize) {
    let started = std::time::Instant::now();
    while open_vault_files(root, vault_id).len() < count {
        assert!(started.elapsed().as_secs() < 30, "the files never got in");
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
}

/// The files the closed vault `vault_id` holds, as a person sees them, by
/// their paths. `None` for one that cannot be read.
pub fn vault_files(
    root: &DataFolder,
    vault_id: &str,
    password: &[u8],
) -> std::collections::BTreeMap<String, Option<Vec<u8>>> {
    crate::vault::open_vault(root, vault_id, password).unwrap();
    let files = open_vault_files(root, vault_id)
        .into_iter()
        .map(|path| {
            let body = crate::vault::fs_read_file(root, vault_id, &format!("/{path}")).ok();
            (path, body)
        })
        .collect();
    crate::vault::close_vault(root, vault_id).unwrap();
    files
}

/// A `.zip` in memory, whose entries a test damages by the ends of their
/// names.
#[derive(Debug, Clone)]
pub struct ZipBytes(pub Vec<u8>);

impl ZipBytes {
    /// A `.zip` of `files`, each a name and what it holds, none compressed.
    pub fn holding(files: &[(&str, &[u8])]) -> Self {
        Self(Vec::new()).with(|_| true, files)
    }

    /// The entries whose names `keep` answers for, then `files`.
    pub fn with(&self, keep: impl Fn(&str) -> bool, files: &[(&str, &[u8])]) -> Self {
        use std::io::Write;
        let stored =
            zip::write::FileOptions::default().compression_method(zip::CompressionMethod::Stored);
        let mut zip = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        if !self.0.is_empty() {
            let mut kept = zip::ZipArchive::new(std::io::Cursor::new(&self.0)).unwrap();
            for index in 0..kept.len() {
                let entry = kept.by_index_raw(index).unwrap();
                if keep(entry.name()) {
                    zip.raw_copy_file(entry).unwrap();
                }
            }
        }
        for (name, body) in files {
            zip.start_file(*name, stored).unwrap();
            zip.write_all(body).unwrap();
        }
        Self(zip.finish().unwrap().into_inner())
    }

    /// The whole name of the entry that ends in `name`.
    pub fn whole_name(&self, name: &str) -> String {
        let at = self.listed(name);
        let len = self.number(at + 28, 2);
        String::from_utf8(self.0[at + 46..at + 46 + len].to_vec()).unwrap()
    }

    /// The entry that ends in `name`, holding `body`.
    pub fn replace(self, name: &str, body: &[u8]) -> Self {
        let whole = self.whole_name(name);
        self.with(|kept| kept != whole, &[(&whole, body)])
    }

    /// The little-endian number in the `len` bytes at `at`.
    fn number(&self, at: usize, len: usize) -> usize {
        self.0[at..at + len]
            .iter()
            .rev()
            .fold(0, |number, byte| (number << 8) | usize::from(*byte))
    }

    /// Where the archive's list keeps the entry.
    fn listed(&self, name: &str) -> usize {
        let end = self
            .0
            .windows(4)
            .rposition(|bytes| bytes == b"PK\x05\x06")
            .expect("a .zip");
        let mut at = self.number(end + 16, 4);
        while at < end {
            let len = self.number(at + 28, 2);
            if self.0[at + 46..at + 46 + len].ends_with(name.as_bytes()) {
                return at;
            }
            at += 46 + len + self.number(at + 30, 2) + self.number(at + 32, 2);
        }
        panic!("{name} is not in the .zip");
    }

    /// Where the entry's own header is.
    fn header(&self, name: &str) -> usize {
        self.number(self.listed(name) + 42, 4)
    }

    /// Where the entry's data starts.
    pub fn data(&self, name: &str) -> usize {
        let header = self.header(name);
        header + 30 + self.number(header + 26, 2) + self.number(header + 28, 2)
    }

    /// Change the byte at `at` of its data, whose checksum no longer matches.
    pub fn damage(mut self, name: &str, at: usize) -> Self {
        let at = self.data(name) + at;
        self.0[at] ^= 0xff;
        self
    }

    /// Change the checksum listed for it, which its data no longer matches.
    pub fn damage_checksum(mut self, name: &str) -> Self {
        let at = self.listed(name) + 16;
        self.0[at] ^= 0xff;
        self
    }

    /// Damage its own header: it is listed and does not open.
    pub fn damage_header(mut self, name: &str) -> Self {
        let at = self.header(name);
        self.0[at] ^= 0xff;
        self
    }

    /// Lock it with a zip password.
    pub fn lock(mut self, name: &str) -> Self {
        let at = self.listed(name) + 8;
        self.0[at] |= 1;
        self
    }

    /// Say it is packed in a way Upriv does not read.
    pub fn pack_unsupported(mut self, name: &str) -> Self {
        let at = self.listed(name) + 10;
        self.0[at..at + 2].copy_from_slice(&12u16.to_le_bytes());
        self
    }

    /// End its data after `len` bytes.
    pub fn cut(mut self, name: &str, len: u32) -> Self {
        let at = self.listed(name) + 20;
        self.0[at..at + 4].copy_from_slice(&len.to_le_bytes());
        self
    }

    /// Declare `size` bytes for it, whatever it holds.
    pub fn declare(mut self, name: &str, size: u32) -> Self {
        let at = self.listed(name) + 24;
        self.0[at..at + 4].copy_from_slice(&size.to_le_bytes());
        self
    }
}

/// A `.zip` that runs `on_read` before each read that reaches `at`.
pub struct WatchedSource<F> {
    zip: std::io::Cursor<Vec<u8>>,
    at: std::ops::Range<u64>,
    on_read: F,
}

impl<F> WatchedSource<F> {
    pub fn new(zip: &ZipBytes, at: std::ops::Range<u64>, on_read: F) -> Self {
        Self {
            zip: std::io::Cursor::new(zip.0.clone()),
            at,
            on_read,
        }
    }
}

impl<F: FnMut() -> std::io::Result<()>> std::io::Read for WatchedSource<F> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let from = self.zip.position();
        if self.at.contains(&from) {
            (self.on_read)()?;
        }
        // A read from before the range ends where it starts.
        let before = self.at.start.checked_sub(from).filter(|left| *left > 0);
        let max = before.map_or(buf.len(), |left| buf.len().min(left as usize));
        self.zip.read(&mut buf[..max])
    }
}

impl<F> std::io::Seek for WatchedSource<F> {
    fn seek(&mut self, pos: std::io::SeekFrom) -> std::io::Result<u64> {
        self.zip.seek(pos)
    }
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
