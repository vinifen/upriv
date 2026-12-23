//! What a new vault is copied from, when what was chosen holds a vault
//! (`super::found_vault`): a `.zip` ([`ZipVault`]) or a folder
//! (`super::folder_vault`).
//!
//! A copy takes the vault's own files alone ([`is_store_file`]) and the
//! backups beside its folder. Its settings and its header are read on their
//! own ([`VaultSource::read_small`]). Whatever else was chosen with it is
//! passed over.

use std::cell::Cell;
use std::collections::HashSet;
use std::io::{Read, Seek};

use zip::result::ZipError;
use zip::ZipArchive;

use crate::error::{Result, UprivError};
use crate::paths::{POSITIONS_FILE_NAME, STORE_DIR_NAME};
use crate::store::{
    parse_header_bytes, portable_name, KdfCost, VaultHeader, DATA_DIR_NAME, HEADER_COPY_FILE_NAME,
    HEADER_DIR_NAME, HEADER_FILE_NAME,
};

use super::archive_import::{archive_invalid, listed_name, zip_entries};
use super::found_vault::{FoundVault, VAULT_FILES};
use super::zip_io::{read_small_zip_entry, ZIP_EXPAND_FACTOR};

/// Far above any real header file.
const HEADER_READ_MAX: u64 = 64 * 1024;

/// One file to copy.
pub(super) struct SourceFile<P> {
    /// Where its source keeps it.
    pub(super) place: P,
    /// Its path in `store/`, or a backup's file name.
    pub(super) name: String,
    pub(super) size: u64,
}

/// What `files` come to.
pub(super) fn total_size<P>(files: &[SourceFile<P>]) -> u64 {
    files
        .iter()
        .fold(0, |total: u64, file| total.saturating_add(file.size))
}

/// What a copy of the vault takes.
pub(super) struct VaultFiles<P> {
    pub(super) store: Vec<SourceFile<P>>,
    pub(super) backups: Vec<SourceFile<P>>,
    /// The bytes the backups may come to.
    pub(super) backups_max: u64,
}

/// The one vault in what was chosen, read without its password.
pub(super) trait VaultSource {
    /// Where one of its files is.
    type Place;

    /// Where the vault is in what was chosen.
    fn found(&self) -> &FoundVault;

    /// The file at `path` in the vault's folder, whole. `None` when it is not
    /// there, does not read, or holds more than `max` bytes.
    fn read_small(&mut self, path: &str, max: u64) -> Option<Vec<u8>>;

    /// How many backups the vault carries, by their names alone.
    fn count_backups(&mut self) -> usize;

    /// The files a copy takes. A stop fails the reads this makes, which would
    /// count as damage: ask the job right after it.
    fn files(&mut self) -> Result<VaultFiles<Self::Place>>;

    /// The bytes a copy of `files` reads, for its progress.
    fn bytes_to_read(&self, files: &VaultFiles<Self::Place>) -> u64;

    fn open(&mut self, file: &SourceFile<Self::Place>) -> std::io::Result<Box<dyn Read + '_>>;

    /// `Ok` when `error`, from reading one file, is damage of that file. An
    /// error when what was chosen no longer reads: it ends the import.
    fn only_this_file(&self, error: std::io::Error) -> Result<()>;
}

/// Whether a copy of the vault takes `name`, a path in `store/`: one of
/// [`VAULT_FILES`], the positions list, or a file of `data/`, where a blob
/// sits in a shard folder. A file there no index names comes along too, for
/// the first unlock to set aside.
pub(super) fn is_store_file(name: &str) -> bool {
    let parts: Vec<&str> = name.split('/').collect();
    match parts.as_slice() {
        [file] => *file == POSITIONS_FILE_NAME,
        [DATA_DIR_NAME, rest @ ..] => {
            rest.len() <= 2 && rest.iter().all(|part| portable_name(part) == *part)
        }
        [dir, file] => VAULT_FILES.contains(&(*dir, *file)),
        _ => false,
    }
}

/// The unlock effort the vault's header names in the clear: the one of the
/// newer of its two header files that read. `FileTooNew` when either is a
/// newer Upriv's, which this Upriv does not read.
pub(super) fn header_effort<S: VaultSource>(source: &mut S) -> Result<Option<KdfCost>> {
    let mut headers = Vec::with_capacity(2);
    for file in [HEADER_FILE_NAME, HEADER_COPY_FILE_NAME] {
        let path = format!("{STORE_DIR_NAME}/{HEADER_DIR_NAME}/{file}");
        let Some(raw) = source.read_small(&path, HEADER_READ_MAX) else {
            continue;
        };
        match parse_header_bytes(&raw) {
            Err(error @ UprivError::FileTooNew { .. }) => return Err(error),
            parsed => headers.extend(parsed.ok()),
        }
    }
    Ok(headers
        .into_iter()
        .max_by_key(VaultHeader::newest_generation)
        .and_then(|header| header.kdf_cost()))
}

/// A vault in a `.zip`.
pub(super) struct ZipVault<'n, R> {
    archive: ZipArchive<R>,
    /// The archive's own file failed (`super::archive_import::NotedSource`).
    source_failed: &'n Cell<bool>,
    found: FoundVault,
    /// The archive's own size.
    packed: u64,
}

impl<'n, R: Read + Seek> ZipVault<'n, R> {
    pub(super) fn new(
        archive: ZipArchive<R>,
        source_failed: &'n Cell<bool>,
        found: FoundVault,
        packed: u64,
    ) -> Self {
        Self {
            archive,
            source_failed,
            found,
            packed,
        }
    }
}

impl<R: Read + Seek> VaultSource for ZipVault<'_, R> {
    /// Its entry's index.
    type Place = usize;

    fn found(&self) -> &FoundVault {
        &self.found
    }

    fn read_small(&mut self, path: &str, max: u64) -> Option<Vec<u8>> {
        let listed = self
            .archive
            .file_names()
            .find(|listed| self.found.inside(&listed_name(listed).0) == Some(path))?
            .to_string();
        read_small_zip_entry(&mut self.archive, &listed, max)
    }

    fn count_backups(&mut self) -> usize {
        self.archive
            .file_names()
            .map(listed_name)
            .filter(|(name, is_dir)| !is_dir && self.found.carried_backup(name).is_some())
            .count()
    }

    /// Refuses what no accident makes: a path that leaves the vault's folder,
    /// a file of the vault there twice, and a vault that unpacks to more than
    /// [`ZIP_EXPAND_FACTOR`] times the archive's size.
    fn files(&mut self) -> Result<VaultFiles<usize>> {
        let mut store = Vec::new();
        let mut backups = Vec::new();
        let mut taken = HashSet::new();
        let mut left = self.packed.saturating_mul(ZIP_EXPAND_FACTOR);
        for entry in zip_entries(&mut self.archive, self.source_failed)? {
            if entry.is_dir || entry.symlink {
                continue;
            }
            let file = |name: &str| SourceFile {
                place: entry.index,
                name: name.to_string(),
                size: entry.declared_size,
            };
            if let Some(name) = self.found.carried_backup(&entry.name) {
                backups.push(file(name));
                continue;
            }
            let Some(path) = self.found.inside(&entry.name) else {
                continue;
            };
            if path.split('/').any(|part| part == "..") {
                return Err(archive_invalid("a path in this .zip leaves its folder"));
            }
            let in_store = path
                .strip_prefix(STORE_DIR_NAME)
                .and_then(|path| path.strip_prefix('/'));
            let Some(name) = in_store.filter(|name| is_store_file(name)) else {
                continue;
            };
            if !taken.insert(name.to_lowercase()) {
                return Err(archive_invalid("this .zip holds a file of the vault twice"));
            }
            left = left.checked_sub(entry.declared_size).ok_or_else(|| {
                archive_invalid("this .zip unpacks to more than a vault of its size holds")
            })?;
            store.push(file(name));
        }
        Ok(VaultFiles {
            store,
            backups,
            backups_max: left,
        })
    }

    /// The archive's own bytes, whatever they unpack to.
    fn bytes_to_read(&self, _: &VaultFiles<usize>) -> u64 {
        self.packed
    }

    fn open(&mut self, file: &SourceFile<usize>) -> std::io::Result<Box<dyn Read + '_>> {
        match self.archive.by_index(file.place) {
            Ok(entry) => Ok(Box::new(entry)),
            Err(ZipError::Io(error)) => Err(error),
            Err(error) => Err(std::io::Error::other(error)),
        }
    }

    fn only_this_file(&self, error: std::io::Error) -> Result<()> {
        if self.source_failed.get() {
            return Err(error.into());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use super::super::found_vault::{in_zip, Found};
    use super::*;
    use crate::test_support::ZipBytes;

    /// The files a copy of the vault in `zip` takes from `store/`, by name and
    /// size, and what its backups may come to.
    fn files_of(zip: &ZipBytes) -> Result<(Vec<(String, u64)>, u64)> {
        let source_failed = Cell::new(false);
        let archive = ZipArchive::new(Cursor::new(&zip.0[..])).unwrap();
        let Found::Vault(found) = in_zip(&archive) else {
            panic!("a vault")
        };
        let mut vault = ZipVault::new(archive, &source_failed, found, zip.0.len() as u64);
        let files = vault.files()?;
        let store = files.store.into_iter().map(|file| (file.name, file.size));
        Ok((store.collect(), files.backups_max))
    }

    const HEADER: &str = "notes/store/header/vault.header";

    #[test]
    fn a_zip_that_no_accident_makes_is_refused() {
        for (names, says) in [
            (
                [
                    "notes/store/data/ab/../../../../x",
                    "notes/store/data/ab/1.blob",
                ],
                "leaves its folder",
            ),
            (["notes/../x", "notes/store/data/ab/1.blob"], "leaves"),
            (
                ["notes/store/data/ab/1.blob", "notes/store/data/ab/1.blob"],
                "twice",
            ),
            (
                ["notes/store/data/ab/1.blob", "notes/store/data/AB/1.BLOB"],
                "twice",
            ),
        ] {
            let zip = ZipBytes::holding(&[(HEADER, b"h"), (names[0], b"a"), (names[1], b"b")]);
            let refused = files_of(&zip);
            assert!(
                matches!(&refused, Err(UprivError::ImportArchiveInvalid { detail }) if detail.contains(says)),
                "{names:?}: {refused:?}"
            );
        }
        // Outside the vault's folder a name costs nothing.
        let beside = ZipBytes::holding(&[(HEADER, b"h"), ("a.txt", b"a"), ("a.txt", b"b")]);
        assert_eq!(files_of(&beside).unwrap().0.len(), 1);
    }

    #[test]
    fn a_vault_unpacks_to_at_most_eight_times_its_zip() {
        let zip = ZipBytes::holding(&[(HEADER, b"h"), ("notes/store/data/ab/1.blob", b"a")]);
        let most = 8 * zip.0.len() as u64 - 1;
        let at = |size: u64| files_of(&zip.clone().declare("1.blob", size as u32));
        let (store, left) = at(most - 5).unwrap();
        assert_eq!(store[1], ("data/ab/1.blob".to_string(), most - 5));
        assert_eq!(left, 5);
        assert_eq!(at(most).unwrap().1, 0);
        assert!(matches!(
            at(most + 1),
            Err(UprivError::ImportArchiveInvalid { .. })
        ));
    }

    #[test]
    fn a_copy_takes_the_vaults_own_files_and_nothing_a_system_or_a_person_left() {
        for taken in [
            "header/vault.header",
            "header/vault.header.copy",
            "index/root.idx.enc",
            "index/root.idx.enc.copy",
            "positions.json",
            "data/ab/0123.blob",
            // What a sync tool made beside a blob, and a file no shard holds:
            // the first unlock sets both aside.
            "data/ab/0123 (1).blob",
            "data/0123.blob",
        ] {
            assert!(is_store_file(taken), "{taken}");
        }
        for passed_over in [
            "DANGER-DO-NOT-EDIT.md",
            ".DS_Store",
            "header",
            "header/vault.header.old.12.ab",
            "header/desktop.ini",
            "index/root.idx.enc.tmp.12.ab",
            "header/deep/vault.header",
            "data",
            "data/ab/cd/0123.blob",
            "data/ab/a:b.blob",
            "data//0123.blob",
            "positions.json/x",
        ] {
            assert!(!is_store_file(passed_over), "{passed_over}");
        }
    }
}
