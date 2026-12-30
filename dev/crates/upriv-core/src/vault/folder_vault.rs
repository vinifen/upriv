//! A chosen folder: the look that says what it holds ([`look_into`]), and the
//! vault a copy reads from it ([`FolderVault`]).
//!
//! The look reads names and opens no file. It goes down breadth first as far
//! as a vault's `store/` can be ([`MAX_FOLDERS_ABOVE`]) and into at most
//! [`LOOK_MAX_FOLDERS`] folders, because each one takes time on a phone: a
//! choice that holds more reads as files. In a `store/` it asks for the files
//! that mark a vault, and lists it only when none is there. Links, and folders
//! that cannot be listed, are passed over.

use std::io::Read;
use std::path::{Path, PathBuf};

use crate::error::{ImportBlockReason, Result, UprivError};
use crate::host_fs::{entry_kind, exact_path, symlink_metadata, DirEntry, EntryKind, HostFsQuery};
use crate::paths::{open_nofollow, NofollowMode, STORE_DIR_NAME, UPRIV_DIR_NAME};
use crate::session::Job;
use crate::store::{DATA_DIR_NAME, HEADER_DIR_NAME, INDEX_DIR_NAME};

use super::found_vault::{find, Found, FoundVault, MAX_FOLDERS_ABOVE, VAULT_FILES};
use super::import_probe::ImportNote;
use super::os_import::{
    join_logical, list_folder, read_reason, source_gone, ChosenItem, ChosenName,
};
use super::unread::GapReader;
use super::vault_source::{is_store_file, total_size, SourceFile, VaultFiles, VaultSource};

/// The most folders the look goes into.
const LOOK_MAX_FOLDERS: usize = 200;

/// What a chosen folder holds.
pub(super) enum ChosenFolder<'j> {
    Vault(FolderVault<'j>),
    /// Files that go into a new vault, and why, when a vault is in them.
    Files(Option<ImportNote>),
}

/// A file or folder on the way down from one folder.
struct Item {
    /// Its path from there.
    name: String,
    place: PathBuf,
    is_dir: bool,
    /// Its size, when its folder's listing tells it, as a phone's does.
    size: Option<u64>,
}

impl Item {
    /// The folder at `place`, where the way down starts. A link is none.
    fn top(name: String, place: &Path) -> Self {
        Self {
            name,
            place: place.to_path_buf(),
            is_dir: matches!(entry_kind(place), Ok(EntryKind::Dir)),
            size: None,
        }
    }

    /// What this folder holds, sorted by name, without the links.
    fn items(&self) -> std::result::Result<Vec<Self>, ImportBlockReason> {
        let item = |entry: DirEntry| {
            let kind = entry.file_type().ok().filter(|kind| !kind.is_symlink())?;
            Some(Self {
                name: join_logical(&self.name, &entry.file_name().to_string_lossy()),
                place: entry.path(),
                is_dir: kind.host_is_dir(),
                size: entry.known_len(),
            })
        };
        let listed = list_folder(&self.place)?;
        Ok(listed.into_iter().filter_map(item).collect())
    }

    /// The files of this `store/` that mark a vault.
    fn marks(&self) -> Vec<Self> {
        let mark = |(dir, file): &(&str, &str)| Self {
            name: format!("{}/{dir}/{file}", self.name),
            place: self.place.join(dir).join(file),
            is_dir: false,
            size: None,
        };
        let is_there = |mark: &Self| matches!(entry_kind(&mark.place), Ok(EntryKind::File));
        VAULT_FILES.iter().map(mark).filter(is_there).collect()
    }

    /// This file, for a copy that knows it as `name`.
    fn to_copy(&self, name: &str) -> SourceFile<PathBuf> {
        let on_disk = || Some(symlink_metadata(&self.place).ok()?.len());
        SourceFile {
            place: self.place.clone(),
            name: name.to_string(),
            size: self.size.or_else(on_disk).unwrap_or(0),
        }
    }
}

/// What the folder `chosen` holds. A stop of `job` ends the look.
pub(super) fn look_into<'j>(chosen: ChosenItem<'_>, job: &'j Job) -> Result<ChosenFolder<'j>> {
    if !chosen.path.is_absolute() {
        return Err(UprivError::ImportArchiveNotFound(chosen.path.into()));
    }
    let (_, name, _) = ChosenName::Kept(chosen.name).of(chosen.path);
    let mut items = vec![Item::top(name, &exact_path(chosen.path))];
    let mut met = 0;
    let mut looked_into = 0;
    while let Some(item) = items.get(met) {
        met += 1;
        let depth = item.name.split('/').count();
        let own_name = item.name.rsplit('/').next();
        let is_store = own_name == Some(STORE_DIR_NAME);
        let is_listed = depth <= MAX_FOLDERS_ABOVE && own_name != Some(UPRIV_DIR_NAME);
        if !item.is_dir || !(is_store || is_listed) {
            continue;
        }
        job.ensure_running()?;
        if looked_into == LOOK_MAX_FOLDERS {
            return Ok(ChosenFolder::Files(None));
        }
        looked_into += 1;
        let mut inside = if is_store { item.marks() } else { Vec::new() };
        // A folder that only has the name of a vault's is looked into as any other.
        if inside.is_empty() && is_listed {
            inside = item.items().unwrap_or_default();
        }
        items.extend(inside);
    }
    let found = match find(items.iter().map(|item| (item.name.as_str(), item.is_dir))) {
        Found::Vault(found) => found,
        files => return Ok(ChosenFolder::Files(ImportNote::of(&files))),
    };
    let is_store = |item: &&Item| item.is_dir && found.inside(&item.name) == Some(STORE_DIR_NAME);
    let store = items
        .iter()
        .find(is_store)
        .expect("the look met its store/");
    let store = store.place.clone();
    items.retain(|item| !item.is_dir && found.carried_backup(&item.name).is_some());
    Ok(ChosenFolder::Vault(FolderVault {
        found,
        store,
        backups: items,
        job,
    }))
}

/// A vault in a chosen folder.
pub(super) struct FolderVault<'j> {
    found: FoundVault,
    /// Its `store/`.
    store: PathBuf,
    backups: Vec<Item>,
    job: &'j Job,
}

impl FolderVault<'_> {
    pub(super) fn store(&self) -> &Path {
        &self.store
    }
}

/// Whether a copy of the vault takes files from the folder `name`, a path in
/// `store/` ([`is_store_file`]).
fn is_store_folder(name: &str) -> bool {
    match name.split_once('/') {
        Some((dir, shard)) => dir == DATA_DIR_NAME && !shard.contains('/'),
        None => [HEADER_DIR_NAME, INDEX_DIR_NAME, DATA_DIR_NAME].contains(&name),
    }
}

/// A file of the vault. Its end fails when the disk could not read a part of
/// it, as a `.zip` entry's does by its checksum.
struct PartReader(GapReader);

impl Read for PartReader {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        match self.0.read(buf)? {
            0 if self.0.has_gaps() && !buf.is_empty() => {
                Err(std::io::Error::other("the disk could not read all of it"))
            }
            read => Ok(read),
        }
    }
}

impl VaultSource for FolderVault<'_> {
    type Place = PathBuf;

    fn found(&self) -> &FoundVault {
        &self.found
    }

    /// Nothing above what was chosen is read: a chosen `store/` shows no
    /// vault folder, so it has no file beside it.
    fn read_small(&mut self, path: &str, max: u64) -> Option<Vec<u8>> {
        let in_store = path
            .strip_prefix(STORE_DIR_NAME)
            .and_then(|path| path.strip_prefix('/'));
        let place = match in_store {
            Some(path) => self.store.join(path),
            None => {
                self.found.folder_name()?;
                self.store.with_file_name(path)
            }
        };
        let file = open_nofollow(&place, NofollowMode::Read).ok()?;
        let mut bytes = Vec::new();
        file.take(max + 1).read_to_end(&mut bytes).ok()?;
        (bytes.len() as u64 <= max).then_some(bytes)
    }

    fn count_backups(&mut self) -> usize {
        self.backups.len()
    }

    /// A folder that cannot be listed goes in as a file, which does not open
    /// either: in `data/` that is one damaged part.
    fn files(&mut self) -> Result<VaultFiles<PathBuf>> {
        let top = Item::top(String::new(), &self.store);
        let mut waiting = top.items().map_err(|_| UprivError::ImportSourceGone)?;
        let mut store = Vec::new();
        while let Some(item) = waiting.pop() {
            let is_taken = if item.is_dir {
                is_store_folder(&item.name)
            } else {
                is_store_file(&item.name)
            };
            if !is_taken {
                continue;
            }
            if item.is_dir {
                self.job.ensure_running()?;
                if let Ok(inside) = item.items() {
                    waiting.extend(inside);
                    continue;
                }
            }
            store.push(item.to_copy(&item.name));
        }
        let backup = |item: &Item| Some(item.to_copy(self.found.carried_backup(&item.name)?));
        Ok(VaultFiles {
            store,
            backups: self.backups.iter().filter_map(backup).collect(),
            backups_max: u64::MAX,
        })
    }

    fn bytes_to_read(&self, files: &VaultFiles<PathBuf>) -> u64 {
        total_size(&files.store).saturating_add(total_size(&files.backups))
    }

    fn open(&mut self, file: &SourceFile<PathBuf>) -> std::io::Result<Box<dyn Read + '_>> {
        let opened = open_nofollow(&file.place, NofollowMode::Read)?;
        let part = GapReader::of_chosen(opened, file.size, &self.store);
        Ok(Box::new(self.job.progress_reader(PartReader(part))))
    }

    fn only_this_file(&self, error: std::io::Error) -> Result<()> {
        if source_gone(&self.store, read_reason(&error)) {
            return Err(UprivError::ImportSourceGone);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use tempfile::TempDir;

    use super::*;
    use crate::session::{stop_job, JobKind};
    use crate::test_support::{exact_tempdir, test_job_id};
    use crate::vault::{probe_import_folder, ImportProbe, ImportProbeKind};

    const MARK: &str = "store/header/vault.header";

    /// A folder that holds `names`: a folder for each that ends in `/`, and an
    /// empty file for any other.
    fn holding(names: &[&str]) -> TempDir {
        let dir = exact_tempdir();
        for name in names {
            let path = dir.path().join(name);
            if name.ends_with('/') {
                std::fs::create_dir_all(path).unwrap();
            } else {
                std::fs::create_dir_all(path.parent().unwrap()).unwrap();
                std::fs::write(path, b"").unwrap();
            }
        }
        dir
    }

    /// The `store/` that the look into `path` finds and how many other items
    /// were chosen with it, or the note about its files.
    fn looked(path: &Path) -> std::result::Result<(PathBuf, usize), Option<ImportNote>> {
        match look_into(ChosenItem { path, name: None }, &Job::untracked()).unwrap() {
            ChosenFolder::Vault(vault) => Ok((vault.store, vault.found.other_items)),
            ChosenFolder::Files(note) => Err(note),
        }
    }

    #[test]
    fn a_vault_is_found_from_every_folder_around_it() {
        let folder = "Notes-upriv/Notes-upriv/notes";
        let marked = format!("{folder}/{MARK}");
        let photo = format!("{folder}/photo.jpg");
        let tmp = holding(&[&marked, &photo, "Notes-upriv/a.txt"]);
        let store = tmp.path().join(folder).join("store");
        // Itself, the vault's folder, an export's, and the one a system adds.
        for (chosen, others) in store.ancestors().zip([0, 1, 1, 2]) {
            assert_eq!(looked(chosen), Ok((store.clone(), others)), "{chosen:?}");
        }
        // One more folder above it is too many.
        assert_eq!(looked(tmp.path()), Err(None));
    }

    #[test]
    fn each_of_the_vaults_own_files_marks_it_alone() {
        for (dir, file) in VAULT_FILES {
            let tmp = holding(&[&format!("store/{dir}/{file}")]);
            assert_eq!(looked(tmp.path()), Ok((tmp.path().join("store"), 0)));
        }
    }

    #[test]
    fn a_vault_is_found_in_a_folder_that_only_has_the_name_of_its_store() {
        let marked = format!("store/notes/{MARK}");
        let tmp = holding(&[&marked, "store/a.txt"]);
        let shop = tmp.path().join("store");
        assert_eq!(looked(&shop), Ok((shop.join("notes/store"), 1)));
    }

    #[test]
    fn files_that_hold_no_one_vault_say_why() {
        let (a, b) = (format!("a/{MARK}"), format!("b/{MARK}"));
        let a_folder = format!("{a}/");
        let in_data_folder = format!("Upriv/.upriv/vaults/{a}");
        for (names, note) in [
            (&["a.txt", "docs/store/header/readme.txt"][..], None),
            // A folder with the name of one of the vault's files.
            (&[&a_folder], None),
            (&[&a, &b], Some(ImportNote::SeveralVaults)),
            (&[&in_data_folder], Some(ImportNote::DataFolder)),
            // A plain-text export, whose documents hold a vault.
            (&[&a, ".upriv-meta/vault_settings.toml"], None),
        ] {
            let tmp = holding(names);
            assert_eq!(looked(tmp.path()), Err(note), "{names:?}");
        }
        let tmp = holding(&[&in_data_folder]);
        let upriv = tmp.path().join("Upriv/.upriv");
        assert_eq!(looked(&upriv), Err(Some(ImportNote::DataFolder)));
    }

    #[cfg(unix)]
    #[test]
    fn a_link_is_passed_over() {
        let vault = holding(&[MARK]);
        let store = vault.path().join("store");
        let tmp = tempfile::tempdir().unwrap();
        let (notes, link) = (tmp.path().join("notes"), tmp.path().join("store"));
        std::os::unix::fs::symlink(vault.path(), &notes).unwrap();
        std::os::unix::fs::symlink(&store, &link).unwrap();
        for chosen in [tmp.path(), &notes, &link] {
            assert_eq!(looked(chosen), Err(None), "{chosen:?}");
        }
    }

    /// The chosen folder and a `store/` count among the folders it goes into.
    #[test]
    fn the_look_ends_at_its_limit() {
        let marked = format!("z/{MARK}");
        let beside = |count: usize| {
            let names: Vec<String> = (0..count).map(|name| format!("{name}/")).collect();
            let names: Vec<&str> = names.iter().map(String::as_str).collect();
            holding(&[&[marked.as_str()][..], &names].concat())
        };
        let most = LOOK_MAX_FOLDERS - 3;
        let tmp = beside(most);
        assert_eq!(looked(tmp.path()), Ok((tmp.path().join("z/store"), most)));
        assert_eq!(looked(beside(most + 1).path()), Err(None));
    }

    #[test]
    fn a_stop_ends_the_look() {
        let tmp = holding(&[MARK]);
        let id = test_job_id();
        let stopped = Job::run(&id, JobKind::ImportProbe, None, |job| {
            stop_job(&id).unwrap();
            let chosen = ChosenItem {
                path: tmp.path(),
                name: None,
            };
            look_into(chosen, job).map(|_| ())
        });
        assert!(matches!(stopped, Err(UprivError::JobStopped)));
    }

    /// A phone's picked folder is known by the name its picker gave, since its
    /// path does not end in it.
    #[test]
    fn a_vault_without_settings_takes_the_name_of_its_folder() {
        let tmp = holding(&[&format!("notes/{MARK}"), "documents/a.txt"]);
        let probed = |path: &str, name| {
            let path = &tmp.path().join(path);
            probe_import_folder(ChosenItem { path, name }, &test_job_id()).unwrap()
        };
        let own = probed("notes", None);
        assert_eq!(own.kind, ImportProbeKind::Store);
        assert_eq!(own.vault_name.as_deref(), Some("notes"));
        let named = probed("notes", Some("Field notes"));
        assert_eq!(named.vault_name.as_deref(), Some("Field notes"));
        assert_eq!(
            probed("documents", None),
            ImportProbe::of(ImportProbeKind::Folder)
        );
    }

    #[test]
    fn a_folder_with_no_full_path_is_not_looked_for() {
        let chosen = ChosenItem {
            path: Path::new("notes"),
            name: None,
        };
        let refused = look_into(chosen, &Job::untracked()).map(|_| ());
        assert!(matches!(refused, Err(UprivError::ImportArchiveNotFound(_))));
    }
}
