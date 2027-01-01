//! What a chosen `.zip` or folder holds, by the names in it: a vault that
//! comes in as it is, or files that go into a new one.
//!
//! A vault is a `store/` folder that holds any one of [`VAULT_FILES`]. Two of
//! them are copies, so a vault that lost one of them, or its whole header, is
//! still found. It has at most [`MAX_FOLDERS_ABOVE`] folders above it, a
//! chosen folder counting as the first: the vault's own, an export's, and the
//! one a system adds when it extracts an archive.
//!
//! Only imports use this rule. A backup is known by the one layout Upriv
//! writes (`super::zip_io::StoreEnvelope`).
//!
//! A name here is a path with `/` between its parts and none at its ends, and
//! whether it is a folder's. The names of a chosen folder start with its own.

use std::collections::HashSet;
use std::io::{Read, Seek};
use std::str::Split;

use zip::ZipArchive;

use crate::paths::{
    ASIDE_MARK, ERASING_DIR_NAME, QUARANTINE_MARK, STORE_DIR_NAME, TEMP_MARK, UNCLAIMED_DIR_NAME,
    UPRIV_DIR_NAME,
};
use crate::store::{
    HEADER_COPY_FILE_NAME, HEADER_DIR_NAME, HEADER_FILE_NAME, INDEX_COPY_FILE_NAME, INDEX_DIR_NAME,
    INDEX_FILE_NAME, META_DIR,
};

use super::archive_import::listed_name;
use super::backup::is_zip_file_name;
use super::backup_meta::backup_meta_path;
use super::carried_backups::CARRIED_BACKUPS_DIR;
use super::carried_settings::ZIP_README_ENTRY;
use super::package::Package;
use super::persistence::PERSISTENCE_FILE_NAME;
use crate::folder_list::FOLDER_FILE_NAME;
use crate::settings::VAULT_SETTINGS_FILE_NAME;

/// Zip comment of a plain-text export. Its package's vault folder is the
/// vault's top folder, and a `store/` there is a document. A zip tool that packs it
/// again drops the comment; a carried `.upriv-meta/` still marks it.
pub(super) const PLAIN_ZIP_COMMENT: &str = "Upriv plain-text vault export";

/// The most folders a vault's `store/` has above it in what was chosen.
pub(super) const MAX_FOLDERS_ABOVE: usize = 3;

/// The vault's own files in `store/`, beside its data: the folder and the name
/// of each. Any one of them marks a vault.
pub(super) const VAULT_FILES: [(&str, &str); 4] = [
    (HEADER_DIR_NAME, HEADER_FILE_NAME),
    (HEADER_DIR_NAME, HEADER_COPY_FILE_NAME),
    (INDEX_DIR_NAME, INDEX_FILE_NAME),
    (INDEX_DIR_NAME, INDEX_COPY_FILE_NAME),
];

/// What was chosen holds.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Found {
    /// Files: documents, or a plain-text export.
    Files,
    Vault(FoundVault),
    SeveralVaults,
    /// A data folder: a `.upriv`, or a folder that holds one.
    DataFolder,
}

/// The one vault in what was chosen.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct FoundVault {
    /// The folder that holds its `store/`, the vault's own. Empty when
    /// `store/` is at the top of a `.zip` or is the chosen folder.
    folder: String,
    /// The files and folders that are not the vault's ([`other_items`]).
    pub(super) other_items: usize,
}

impl FoundVault {
    /// The name of its folder: the vault's id when Upriv wrote it. `None` when
    /// what was chosen shows no folder around `store/`.
    pub(super) fn folder_name(&self) -> Option<&str> {
        let name = self.folder.rsplit('/').next();
        name.filter(|name| !name.is_empty())
    }

    /// The path in its folder that `name` is.
    pub(super) fn inside<'a>(&self, name: &'a str) -> Option<&'a str> {
        under(name, &self.folder)
    }

    /// The file name of the backup zip that `name` is, when it is one the
    /// vault carries: directly in the `upriv-backups/` beside its folder.
    pub(super) fn carried_backup<'a>(&self, name: &'a str) -> Option<&'a str> {
        self.folder_name()?;
        let above = self.folder.rsplit_once('/').map_or("", |(above, _)| above);
        let file = under(under(name, above)?, CARRIED_BACKUPS_DIR)?;
        (!file.contains('/') && is_zip_file_name(file)).then_some(file)
    }
}

/// The path in `folder` that `name` is, and `name` itself for the top (an
/// empty `folder`).
fn under<'a>(name: &'a str, folder: &str) -> Option<&'a str> {
    match folder {
        "" => Some(name),
        folder => name.strip_prefix(folder)?.strip_prefix('/'),
    }
}

/// What `archive` holds, from its own list of names.
pub(super) fn in_zip<R: Read + Seek>(archive: &ZipArchive<R>) -> Found {
    if is_plain_text_export(archive) {
        return Found::Files;
    }
    let names: Vec<(String, bool)> = archive
        .file_names()
        .map(listed_name)
        .filter(|(name, _)| !name.is_empty())
        .collect();
    find(names.iter().map(|(name, is_dir)| (name.as_str(), *is_dir)))
}

/// Whether Upriv wrote `archive` as a plain-text export: its comment says so.
pub(super) fn is_plain_text_export<R: Read + Seek>(archive: &ZipArchive<R>) -> bool {
    archive.comment() == PLAIN_ZIP_COMMENT.as_bytes()
}

/// What `members` hold. A plain-text export is looked for first, whose own
/// documents may hold a vault, and a data folder before the vaults in it.
pub(super) fn find<'a>(members: impl Iterator<Item = (&'a str, bool)> + Clone) -> Found {
    if plain_text_package(members.clone(), false).is_some() {
        return Found::Files;
    }
    if members
        .clone()
        .any(|(name, is_dir)| in_upriv_dir(name, is_dir))
    {
        return Found::DataFolder;
    }
    let mut folders = members
        .clone()
        .filter(|(_, is_dir)| !is_dir)
        .filter_map(|(name, _)| marked_folder(name));
    let Some(folder) = folders.next() else {
        return Found::Files;
    };
    if folders.any(|other| other != folder) {
        return Found::SeveralVaults;
    }
    Found::Vault(FoundVault {
        folder: folder.to_string(),
        other_items: other_items(members, folder),
    })
}

/// The package of a plain-text export: a two-folder export package
/// (`<outer>/<vault>/` + optional `<outer>/.upriv-meta/`) or a re-packed
/// single-folder package (`<vault>/` + `.upriv-meta/`), when the zip's
/// comment says it is one (`exported`), or `.upriv-meta/` sits beside its
/// vault folder and holds no `upriv-backup.json`: a backup, or an export of
/// one, carries that folder too (`super::backup_meta`). Its vault folder is
/// the vault's root. Documents a person packed have no such package, even
/// when they have the same shape.
pub(super) fn plain_text_package<'a>(
    members: impl Iterator<Item = (&'a str, bool)> + Clone,
    exported: bool,
) -> Option<Package> {
    let is_export = |package: &Package| {
        let meta_folder = package.beside(META_DIR);
        let backup_meta = package.beside(&backup_meta_path());
        let mut names = members.clone().map(|(name, _)| name);
        exported
            || (names
                .clone()
                .any(|name| name == meta_folder || package.meta(name).is_some())
                && names.all(|name| name != backup_meta))
    };
    Package::find_two_folder(members.clone())
        .filter(is_export)
        .or_else(|| Package::find_one_folder(members.clone()).filter(is_export))
}

/// Whether `name` is a `.upriv` folder, or in one, as near the top as a
/// vault's `store/` can be.
fn in_upriv_dir(name: &str, is_dir: bool) -> bool {
    let mut parts = name.split('/');
    let found = parts
        .by_ref()
        .take(MAX_FOLDERS_ABOVE + 1)
        .any(|part| part == UPRIV_DIR_NAME);
    found && (is_dir || parts.next().is_some())
}

/// The folder that holds `store/`, when `name` is one of [`VAULT_FILES`] of a
/// `store/` near enough to the top.
fn marked_folder(name: &str) -> Option<&str> {
    let store = VAULT_FILES.iter().find_map(|(dir, file)| {
        let dir_path = name.strip_suffix(file)?.strip_suffix('/')?;
        dir_path.strip_suffix(dir)?.strip_suffix('/')
    })?;
    let folder = match store.strip_suffix(STORE_DIR_NAME)? {
        "" => return Some(""),
        above => above.strip_suffix('/')?,
    };
    let mut parts = folder.split('/');
    let near = parts.clone().count() <= MAX_FOLDERS_ABOVE;
    (near && parts.all(|part| !matches!(part, "" | "." | ".."))).then_some(folder)
}

/// How many files and folders are neither on the way to the vault in `folder`
/// nor the vault's: beside each folder of that way, and in the vault's own. A
/// folder counts as one, whatever it holds. What systems leave in a folder
/// does not count, nor does anything in `store/`.
fn other_items<'a>(members: impl Iterator<Item = (&'a str, bool)>, folder: &str) -> usize {
    let above = folder.split('/').filter(|part| !part.is_empty());
    let way: Vec<&str> = above.chain([STORE_DIR_NAME]).collect();
    let vault_depth = way.len() - 1;
    let mut others = HashSet::new();
    for (name, is_dir) in members {
        let mut parts = name.split('/');
        // The first part of `name` that leaves the way.
        let left = way
            .iter()
            .zip(parts.by_ref())
            .enumerate()
            .find(|(_, (on_way, part))| *on_way != part);
        let Some((depth, (_, part))) = left else {
            continue;
        };
        let vaults_own = if depth == vault_depth {
            is_in_vault_folder(part)
        } else {
            depth + 1 == vault_depth && is_beside_vault_folder(part, parts, is_dir)
        };
        if !vaults_own && !is_left_by_system(part) {
            others.insert((depth, part));
        }
    }
    others.len()
}

/// Whether `part`, in the vault's folder, is one of its files or folders
/// besides `store/`, or an unfinished or renamed copy of one, whose name
/// starts with that file's.
fn is_in_vault_folder(part: &str) -> bool {
    [
        ZIP_README_ENTRY,
        VAULT_SETTINGS_FILE_NAME,
        PERSISTENCE_FILE_NAME,
        UNCLAIMED_DIR_NAME,
        ERASING_DIR_NAME,
    ]
    .iter()
    .filter_map(|own| part.strip_prefix(own))
    .any(|rest| {
        rest.is_empty()
            || [TEMP_MARK, ASIDE_MARK, QUARANTINE_MARK]
                .iter()
                .any(|mark| rest.starts_with(mark))
    })
}

/// Whether `part`, beside the vault's folder, is `.upriv-meta/`, or an
/// `upriv-backups/` whose member at `rest` is a backup zip or the folder's own
/// file.
fn is_beside_vault_folder(part: &str, mut rest: Split<'_, char>, is_dir: bool) -> bool {
    match (part, rest.next()) {
        (META_DIR, _) => true,
        (CARRIED_BACKUPS_DIR, None) => is_dir,
        (CARRIED_BACKUPS_DIR, Some(file)) => {
            let direct = rest.next().is_none() && !is_dir;
            let upriv_wrote = file == FOLDER_FILE_NAME || is_zip_file_name(file);
            is_left_by_system(file) || (direct && upriv_wrote)
        }
        _ => false,
    }
}

/// A file or folder a system leaves where a person looked or an archive was
/// made.
fn is_left_by_system(name: &str) -> bool {
    name.starts_with("._")
        || ["__MACOSX", ".DS_Store", "desktop.ini", "Thumbs.db"]
            .iter()
            .any(|left| name.eq_ignore_ascii_case(left))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What `names` hold. One that ends in `/` is a folder's.
    fn found(names: &[&str]) -> Found {
        let members: Vec<(String, bool)> = names.iter().map(|name| listed_name(name)).collect();
        find(
            members
                .iter()
                .map(|(name, is_dir)| (name.as_str(), *is_dir)),
        )
    }

    fn vault(folder: &str, other_items: usize) -> Found {
        Found::Vault(FoundVault {
            folder: folder.into(),
            other_items,
        })
    }

    #[test]
    fn a_vault_is_found_in_every_layout_it_comes_in() {
        for (folder, names) in [
            // `store/` at the top of a zip, or chosen itself.
            ("", &["store/header/vault.header", "store/data/"][..]),
            // The vault's folder.
            (
                "notes",
                &[
                    "notes/",
                    "notes/store/header/vault.header",
                    "notes/vault_settings.toml",
                ],
            ),
            // An export, zipped or not.
            (
                "Notes-upriv/notes",
                &[
                    "Notes-upriv/",
                    "Notes-upriv/notes/README.md",
                    "Notes-upriv/notes/store/index/root.idx.enc",
                    "Notes-upriv/upriv-backups/",
                    "Notes-upriv/upriv-backups/20260611120000-notes.zip",
                ],
            ),
            // A backup.
            (
                "notes",
                &[
                    ".upriv-meta/upriv-backup.json",
                    "notes/store/header/vault.header",
                ],
            ),
            // The folder a system adds when it extracts one.
            (
                "Notes-upriv/Notes-upriv/notes",
                &["Notes-upriv/Notes-upriv/notes/store/header/vault.header"],
            ),
        ] {
            assert_eq!(found(names), vault(folder, 0), "{names:?}");
        }
    }

    #[test]
    fn each_of_the_vault_s_own_files_marks_it_alone() {
        for (dir, file) in VAULT_FILES {
            let name = format!("notes/store/{dir}/{file}");
            assert_eq!(found(&[&name]), vault("notes", 0), "{name}");
        }
        for name in [
            "notes/store/data/ab/ab00.blob",
            "notes/store/header/vault.header.old.41.7",
            "notes/store/vault.header",
            "notes/header/vault.header",
            "notes/mystore/header/vault.header",
            "notes/store/header/vault.header/",
            // Four folders above it.
            "a/b/c/notes/store/header/vault.header",
            "../store/header/vault.header",
        ] {
            assert_eq!(found(&[name]), Found::Files, "{name}");
        }
    }

    #[test]
    fn what_is_not_the_vault_s_counts_as_other_items() {
        let marked = "Notes-upriv/notes/store/header/vault.header";
        for (others, names) in [
            // Beside the way to it, and in its folder. A folder is one,
            // whatever it holds.
            (
                3,
                &["a.txt", "docs/a.txt", "docs/b/c.txt", "docs/", "b/"][..],
            ),
            (2, &["Notes-upriv/a.txt", "Notes-upriv/notes/photo.jpg"]),
            // A name that only looks like a copy of one of the vault's files.
            (1, &["Notes-upriv/notes/report.old.pdf"]),
            // The same name at two places is two.
            (2, &["a.txt", "Notes-upriv/a.txt"]),
            // Backups are the vault's only as zips, directly beside it.
            (1, &["Notes-upriv/upriv-backups/readme.txt"]),
            (1, &["Notes-upriv/upriv-backups/saves/a.zip"]),
            (1, &["upriv-backups/a.zip"]),
            // What `store/` holds is passed over.
            (0, &["Notes-upriv/notes/store/photo.jpg"]),
            (
                0,
                &[
                    "__MACOSX/Notes-upriv/._notes",
                    "Notes-upriv/.DS_Store",
                    "Notes-upriv/notes/Desktop.ini",
                    "Notes-upriv/notes/thumbs.db",
                    "Notes-upriv/upriv-backups/.DS_Store",
                ],
            ),
            (
                0,
                &[
                    "Notes-upriv/.upriv-meta/vault_settings.toml",
                    "Notes-upriv/.upriv-meta/upriv-backup.json",
                    "Notes-upriv/upriv-backups/.upriv-folder.toml",
                    "Notes-upriv/notes/README.md",
                    "Notes-upriv/notes/vault_settings.toml",
                    "Notes-upriv/notes/vault_settings.toml.corrupt.20260611120000",
                    "Notes-upriv/notes/persistence.json",
                    "Notes-upriv/notes/persistence.json.tmp.41.7",
                    "Notes-upriv/notes/unclaimed/ab00.blob",
                    "Notes-upriv/notes/erasing/",
                ],
            ),
        ] {
            let names = [&[marked][..], names].concat();
            assert_eq!(
                found(&names),
                vault("Notes-upriv/notes", others),
                "{names:?}"
            );
        }
    }

    #[test]
    fn two_vaults_are_neither() {
        let a = "vaults/a/store/header/vault.header";
        let b = "vaults/b/store/index/root.idx.enc.copy";
        assert_eq!(found(&[a, b]), Found::SeveralVaults);
        assert_eq!(found(&[a]), vault("vaults/a", 0));
    }

    #[test]
    fn a_data_folder_is_known_before_its_vaults() {
        for name in [
            ".upriv/vaults/notes/store/header/vault.header",
            "Upriv/.upriv/app_settings.toml",
            // An unzipped Export data folder, in the folder a system adds.
            "copy/copy/Upriv/.upriv/",
        ] {
            assert_eq!(found(&[name]), Found::DataFolder, "{name}");
        }
        // Too deep, and a file of that name.
        assert_eq!(found(&["a/b/c/d/.upriv/app_settings.toml"]), Found::Files);
        assert_eq!(found(&["Upriv/.upriv"]), Found::Files);
    }

    #[test]
    fn a_vault_in_a_plain_text_export_is_a_document() {
        let names = [
            "Notes-plain-text/.upriv-meta/vault_settings.toml",
            "Notes-plain-text/notes/store/header/vault.header",
        ];
        assert_eq!(found(&names), Found::Files);
        // A backup keeps that folder too, with the file that says so.
        let backup = "Notes-plain-text/.upriv-meta/upriv-backup.json";
        assert_eq!(
            found(&[names[0], names[1], backup]),
            vault("Notes-plain-text/notes", 0)
        );
    }

    #[test]
    fn a_vault_s_paths_and_its_backups_are_told_apart() {
        let Found::Vault(found) = found(&["Notes-upriv/notes/store/header/vault.header"]) else {
            panic!("a vault")
        };
        assert_eq!(found.folder_name(), Some("notes"));
        assert_eq!(
            found.inside("Notes-upriv/notes/vault_settings.toml"),
            Some("vault_settings.toml")
        );
        for other in [
            "Notes-upriv/notes",
            "Notes-upriv/notes-2/a",
            "Notes-upriv/a",
        ] {
            assert_eq!(found.inside(other), None, "{other}");
        }
        let backup = "Notes-upriv/upriv-backups/20260611120000-notes.zip";
        assert_eq!(
            found.carried_backup(backup),
            Some("20260611120000-notes.zip")
        );
        for other in [
            "Notes-upriv/upriv-backups/saves/a.zip",
            "Notes-upriv/upriv-backups/a.txt",
            "Notes-upriv/upriv-backups/.upriv-folder.toml",
            "Notes-upriv/upriv-backups/CON.zip",
            "Notes-upriv/notes/upriv-backups/a.zip",
            "upriv-backups/a.zip",
        ] {
            assert_eq!(found.carried_backup(other), None, "{other}");
        }

        // `store/` at the top: no folder names the vault or carries backups.
        let top = FoundVault {
            folder: String::new(),
            other_items: 0,
        };
        assert_eq!(top.folder_name(), None);
        assert_eq!(top.inside("store/data/a"), Some("store/data/a"));
        assert_eq!(top.carried_backup("upriv-backups/a.zip"), None);
    }
}
