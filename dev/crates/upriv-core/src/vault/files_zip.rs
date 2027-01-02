//! Logical import of a `.zip` of readable files: ordinary documents, or a
//! plain-text export of a vault.
//!
//! Entries are streamed into a new `store/`. Nothing is unpacked onto disk.
//!
//! One entry that fails costs that entry. What the archive's own lists show
//! before the vault exists (a file locked with a zip password, packed in a way
//! Upriv does not read, with a damaged header, or too large for the data
//! folder's drive) is one question, with the room for the rest and the size
//! it unpacks to (`super::archive_import`). A file whose data fails while it
//! is copied, or holds more than its entry declares, is left out and named at
//! the end. Only a failure of the archive's own file, a failed write into the
//! vault, and the person's stop end the import early; an archive none of
//! whose files read answers `ImportArchiveInvalid`.
//!
//! A plain-text export holds its files in its package's vault folder
//! (`super::package`), with `.upriv-meta/` beside that folder; every part of
//! `.upriv-meta/` is optional. The new vault takes the name its settings
//! carry, or else the vault folder's (`super::package::imported_vault_name`).

use std::cell::Cell;
use std::collections::HashSet;
#[cfg(test)]
use std::io::Cursor;
use std::io::{Read, Seek};
use std::path::Path;

use zeroize::Zeroizing;
use zip::ZipArchive;

use crate::error::{ImportBlockReason, Result, UprivError};
use crate::logging::{log_event, LogLevel};
use crate::paths::DataFolder;
use crate::session::{Job, JobKind};
use crate::settings::VaultSettings;
use crate::store::{is_skipped_on_import, KdfCost, META_DIR};

use super::archive_import::{
    archive_invalid, open_archive, ready_to_unpack, zip_entries, zip_error, ArchiveAnswers,
    NotedSource, SizedEntry, Unpacked, ZipEntryMeta,
};
use super::found_vault::{is_plain_text_export, plain_text_package};
use super::fs::{fs_ensure_folder_path_staged, fs_seal_staged_imports, fs_seal_staged_wave};
use super::import_job::{fill_new_vault, ImportedVault};
use super::import_line::confirm_in_groups;
use super::import_names::ImportNames;
use super::import_probe::{ImportProbe, ImportProbeKind};
use super::meta_folder::{
    meta_member, read_carried_effort, read_carried_layout, read_carried_settings, ImportExtras,
    MetaMember,
};
use super::os_import::{largest_importable, log_count, report_unreadable, Blocked, ListedPath};
use super::package::{imported_vault_name, is_os_junk};
use super::zip_io::buffered_zip_reader;

/// What a files `.zip` brings into a new vault, in the archive's order.
#[derive(Debug)]
struct ZipPlan {
    entries: Vec<PlannedZipEntry>,
    /// Folders and files whose own name the vault made portable.
    renamed: usize,
    /// The files that cannot go in, which no entry above names.
    blocked: Blocked,
    /// The vault folder of a plain-text export, which can name the new vault.
    vault_folder: Option<String>,
}

impl ZipPlan {
    /// Each file it brings in: its path from the vault's top as the archive
    /// names it, and the size its entry declares.
    fn files(&self) -> impl Iterator<Item = (&str, u64)> {
        self.entries.iter().filter_map(|entry| match entry {
            PlannedZipEntry::File { raw, size, .. } => Some((raw.as_str(), *size)),
            _ => None,
        })
    }
}

#[derive(Debug)]
enum PlannedZipEntry {
    Directory(String),
    File {
        index: usize,
        /// Its path in the vault.
        logical: String,
        /// Its path from the vault's top as the archive names it.
        raw: String,
        /// The size its entry declares.
        size: u64,
    },
    /// `.upriv-meta/vault_settings.toml`.
    Settings {
        index: usize,
    },
    /// `.upriv-meta/export.json`, the unlock effort.
    Effort {
        index: usize,
    },
    /// `.upriv-meta/.upriv-workspace.json`.
    Workspace {
        index: usize,
        /// The size its entry declares.
        size: u64,
    },
}

/// The members a layout is told by: every entry that is no link and has a
/// name.
fn members(entries: &[ZipEntryMeta]) -> impl Iterator<Item = (&str, bool)> + Clone {
    entries
        .iter()
        .filter(|entry| !entry.symlink && !entry.name.is_empty())
        .map(|entry| (entry.name.as_str(), entry.is_dir))
}

/// One shared top folder is removed when every entry lives under it, so a zip
/// that holds only that folder, or only empty folders inside it, has its root
/// there too. A file at the top means there is no shared folder.
fn shared_root<'a>(entries: &[&'a ZipEntryMeta]) -> Option<&'a str> {
    let mut root = None;
    for entry in entries {
        let top = match entry.name.split_once('/') {
            Some((top, _)) => top,
            None if entry.is_dir => entry.name.as_str(),
            None => return None,
        };
        if top == META_DIR || root.is_some_and(|root| root != top) {
            return None;
        }
        root = Some(top);
    }
    root
}

/// The path under `root` that `name` is; `None` for `root` itself.
fn strip_root<'a>(name: &'a str, root: Option<&str>) -> Option<&'a str> {
    match root {
        None => Some(name),
        Some(root) => name.strip_prefix(root)?.strip_prefix('/'),
    }
}

/// What `entry`, the file `file` of a plain-text export's `.upriv-meta/`,
/// brings. One that cannot be read counts as missing.
fn carried_entry(file: &str, entry: &ZipEntryMeta) -> Option<PlannedZipEntry> {
    if entry.is_dir || entry.blocked.is_some() {
        return None;
    }
    let index = entry.index;
    match meta_member(file) {
        MetaMember::Settings => Some(PlannedZipEntry::Settings { index }),
        MetaMember::Effort => Some(PlannedZipEntry::Effort { index }),
        MetaMember::Workspace => Some(PlannedZipEntry::Workspace {
            index,
            size: entry.declared_size,
        }),
        MetaMember::Other => None,
    }
}

/// Decide vault paths before any vault is created. `exported` is a zip this
/// app wrote. A plain-text export's vault folder is the vault's top folder
/// ([`plain_text_package`]), and only its `.upriv-meta/` is read, for the
/// settings and layout it carries; a zip of documents loses one shared top
/// folder. Every name takes the one the vault gives it ([`ImportNames`]), in
/// the archive's order, so a path the archive holds twice goes in twice, the
/// second as `name_2`. A file whose entry cannot be read, or larger than
/// `largest`, is blocked and takes no name; a folder needs no data, and what
/// the archive carries about the vault counts as missing.
fn plan_files_zip(entries: &[ZipEntryMeta], exported: bool, largest: Option<u64>) -> ZipPlan {
    let package = plain_text_package(members(entries), exported);
    let mut blocked = Blocked::default();
    let mut usable = Vec::new();
    for entry in entries {
        if let Some(reason) = entry.blocked.filter(|_| entry.name.is_empty()) {
            blocked.add_unnamed(reason);
        } else if !(entry.symlink || entry.name.is_empty() || is_os_junk(&entry.name)) {
            // A link is never followed or stored (`node_modules/.bin`).
            usable.push(entry);
        }
    }
    let root = match package {
        Some(_) => None,
        None => shared_root(&usable),
    };
    let mut names = ImportNames::new(true);
    let mut planned = Vec::new();
    for entry in usable {
        let name = entry.name.as_str();
        let in_vault = match &package {
            Some(package) => {
                // What the export carries about the vault, beside its folder.
                if let Some(file) = package.meta(name) {
                    planned.extend(carried_entry(file, entry));
                    continue;
                }
                package.inside(name)
            }
            None => strip_root(name, root),
        };
        let Some(raw) = in_vault.filter(|raw| !is_skipped_on_import(raw)) else {
            continue;
        };
        if entry.is_dir {
            planned.push(PlannedZipEntry::Directory(names.folder(raw)));
            continue;
        }
        let too_large = largest.is_some_and(|largest| entry.declared_size > largest);
        match entry
            .blocked
            .or(too_large.then_some(ImportBlockReason::TooLarge))
        {
            Some(reason) => blocked.add(raw.to_string(), reason),
            None => planned.push(PlannedZipEntry::File {
                index: entry.index,
                logical: names.file(raw),
                raw: raw.to_string(),
                size: entry.declared_size,
            }),
        }
    }
    ZipPlan {
        entries: planned,
        renamed: names.renamed(),
        blocked,
        vault_folder: package.map(|package| package.vault),
    }
}

/// What the wizard shows of a `.zip` of files. Reads the archive's lists and
/// what it carries about the vault, and no other file's data. One none of
/// whose files can be read is refused.
pub(super) fn probe_files_zip<R: Read + Seek>(
    archive: &mut ZipArchive<R>,
    source_failed: &Cell<bool>,
) -> Result<ImportProbe> {
    let entries = zip_entries(archive, source_failed)?;
    let plan = plan_files_zip(&entries, is_plain_text_export(archive), None);
    if plan.blocked.count() > 0 && plan.files().next().is_none() {
        return Err(archive_invalid("no file of this .zip can be read"));
    }
    let mut probe = ImportProbe::of(ImportProbeKind::FilesZip);
    let mut effort = None;
    for entry in &plan.entries {
        match entry {
            // A damaged entry counts as missing, as an unparsable one does.
            PlannedZipEntry::Settings { index } => {
                let mut file = archive
                    .by_index(*index)
                    .map_err(|error| zip_error(error, source_failed))?;
                probe.settings = read_carried_settings(&mut file).unwrap_or_default();
            }
            PlannedZipEntry::Effort { index } => {
                let mut file = archive
                    .by_index(*index)
                    .map_err(|error| zip_error(error, source_failed))?;
                effort = read_carried_effort(&mut file).unwrap_or(None);
            }
            PlannedZipEntry::Workspace { .. } => probe.workspace = true,
            PlannedZipEntry::Directory(_) | PlannedZipEntry::File { .. } => {}
        }
    }
    probe.settings = probe.settings.with_effort(effort);
    probe.vault_name =
        imported_vault_name(probe.settings.vault_name(), plan.vault_folder.as_deref());
    Ok(probe)
}

/// Stage every entry and return the carried layout when `keep_workspace` asks
/// for it. The files go into the vault in groups ([`confirm_in_groups`]). A
/// full wave seals the index, and the tail is sealed once at the end. A file
/// whose data fails is `lost`, by its path from the vault's top as the archive
/// names it, and the copy goes on. A returned error or a stop of `job` ends
/// the fill, and [`fill_new_vault`] settles the new vault: it keeps the files
/// that got in, and deletes it only when none did.
#[allow(clippy::too_many_arguments)]
fn ingest_planned<'p, R: Read + Seek>(
    root: &DataFolder,
    vault_id: &str,
    archive: &mut ZipArchive<R>,
    planned: &'p [PlannedZipEntry],
    keep_workspace: bool,
    source_failed: &Cell<bool>,
    lost: &mut Vec<(ListedPath<'p>, ImportBlockReason)>,
    job: &Job,
) -> Result<Option<Zeroizing<Vec<u8>>>> {
    let mut folders = HashSet::new();
    let mut layout = None;
    let copied = confirm_in_groups(root, vault_id, job, |line| {
        for entry in planned {
            job.ensure_running()?;
            match entry {
                PlannedZipEntry::Directory(logical) => {
                    fs_ensure_folder_path_staged(root, vault_id, logical, &mut folders)?;
                    job.import_write(fs_seal_staged_wave(root, vault_id))?;
                }
                PlannedZipEntry::File {
                    index,
                    logical,
                    raw,
                    size,
                } => {
                    if let Some((parent, _)) = logical.rsplit_once('/') {
                        fs_ensure_folder_path_staged(root, vault_id, parent, &mut folders)?;
                    }
                    let failed = match archive.by_index(*index) {
                        Err(error) => Some(zip_error(error, source_failed)),
                        Ok(entry) => {
                            let mut reader = SizedEntry::new(entry, *size);
                            match line.write(logical, &mut reader, *size) {
                                // The entry's data failed, not the vault it
                                // was going into.
                                Err(error) if reader.failed() => Some(error),
                                written => {
                                    job.import_write(written)?;
                                    None
                                }
                            }
                        }
                    };
                    if let Some(error) = failed {
                        // A stop fails every read.
                        job.ensure_running()?;
                        if source_failed.get() {
                            return Err(error);
                        }
                        lost.push((ListedPath::from_top(raw), ImportBlockReason::Damaged));
                    }
                }
                PlannedZipEntry::Workspace { index, size } if keep_workspace => {
                    // The layout is a convenience: a damaged one leaves the
                    // vault with the default.
                    layout = archive.by_index(*index).ok().and_then(|entry| {
                        read_carried_layout(&mut SizedEntry::new(entry, *size)).unwrap_or(None)
                    });
                }
                PlannedZipEntry::Workspace { .. }
                | PlannedZipEntry::Settings { .. }
                | PlannedZipEntry::Effort { .. } => {}
            }
        }
        Ok(())
    })?;
    copied.end?;
    job.import_write(fs_seal_staged_imports(root, vault_id))?;
    Ok(layout)
}

#[allow(clippy::too_many_arguments)]
fn import_reader<R: Read + Seek>(
    root: &DataFolder,
    settings: VaultSettings,
    new_password: &[u8],
    cost: KdfCost,
    reader: R,
    source_len: u64,
    extras: ImportExtras<'_>,
    answers: ArchiveAnswers,
    job: &Job,
) -> Result<ImportedVault> {
    if new_password.is_empty() {
        return Err(UprivError::WrongPassword);
    }
    extras.check()?;
    job.set_total(source_len);
    let source_failed = Cell::new(false);
    let source = job.progress_reader(NotedSource::new(reader, &source_failed));
    let mut archive = ZipArchive::new(source).map_err(|error| zip_error(error, &source_failed))?;
    let entries = zip_entries(&mut archive, &source_failed)?;
    // A stop fails the reads of the listing, which would count as damage.
    job.ensure_running()?;
    let exported = is_plain_text_export(&archive);
    let mut plan = plan_files_zip(&entries, exported, Some(largest_importable(root)));
    let unpacked = Unpacked::of(source_len, plan.files().map(|(_, size)| size));
    ready_to_unpack(root, &mut plan.blocked, unpacked, answers)?;
    let links = entries.iter().filter(|entry| entry.symlink).count();
    if links > 0 {
        log_event(
            LogLevel::Info,
            "import_symlinks_skipped",
            &[("count", links.to_string().as_str())],
        );
    }
    let mut lost = Vec::new();
    let filled = fill_new_vault(root, settings, new_password, cost, job, |id| {
        let layout = ingest_planned(
            root,
            id,
            &mut archive,
            &plan.entries,
            extras.keep_workspace,
            &source_failed,
            &mut lost,
            job,
        )?;
        if !lost.is_empty() && lost.len() as u64 == unpacked.files {
            return Err(archive_invalid("no file of this .zip could be read"));
        }
        extras.seal(root, id, layout)
    })?;
    plan.blocked.log_left_out();
    log_count("import_renamed", plan.renamed);
    let files = plan.files().map(|(raw, _)| ListedPath::from_top(raw));
    Ok(ImportedVault {
        left_out: plan.blocked.count(),
        renamed: plan.renamed,
        unreadable: report_unreadable(files, &lost),
        ..filled
    })
}

/// [`import_logical_files_zip_path`] of a `.zip` in memory, with nothing
/// answered.
#[cfg(test)]
pub(super) fn import_logical_files_zip(
    root: &DataFolder,
    settings: VaultSettings,
    new_password: &[u8],
    cost: KdfCost,
    zip_bytes: &[u8],
    extras: ImportExtras<'_>,
    job_id: &str,
) -> Result<ImportedVault> {
    let vault_id = settings.vault.id.clone();
    Job::run(job_id, JobKind::VaultImport, Some(&vault_id), |job| {
        import_reader(
            root,
            settings,
            new_password,
            cost,
            Cursor::new(zip_bytes),
            zip_bytes.len() as u64,
            extras,
            ArchiveAnswers::default(),
            job,
        )
    })
}

/// Create a new vault and stream documents into it from the files `.zip` at
/// `zip_path`, an absolute path, one entry at a time, as the job `job_id`.
/// `answers` is what the person already said about it (`super::archive_import`).
#[allow(clippy::too_many_arguments)]
pub fn import_logical_files_zip_path(
    root: &DataFolder,
    settings: VaultSettings,
    new_password: &[u8],
    cost: KdfCost,
    zip_path: &Path,
    extras: ImportExtras<'_>,
    answers: ArchiveAnswers,
    job_id: &str,
) -> Result<ImportedVault> {
    let vault_id = settings.vault.id.clone();
    Job::run(job_id, JobKind::VaultImport, Some(&vault_id), |job| {
        let (file, len) = open_archive(zip_path)?;
        import_reader(
            root,
            settings,
            new_password,
            cost,
            buffered_zip_reader(file)?,
            len,
            extras,
            answers,
            job,
        )
    })
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::io::Write;

    use zip::write::FileOptions;
    use zip::{CompressionMethod, ZipWriter};

    use super::super::archive_import::listed_name;
    use super::super::found_vault::{find, Found, PLAIN_ZIP_COMMENT};
    use super::super::import_probe::{probe_import_zip_bytes, probe_zip};
    use super::super::meta_folder::CarriedSettings;
    use super::super::os_import::{with_file_limit, with_free_bytes, BlockedItems};
    use super::*;
    use crate::error::ImportBlockedItem;
    use crate::host_fs::HostFsQuery;
    use crate::store::stored_bytes;
    use crate::test_support::{
        data_folder_with, patterned, quiet_settings, test_job_id, vault_files, wait_for_files,
        WatchedSource, ZipBytes, FAST_KDF,
    };

    const PW: &[u8] = b"pass-word-ok";

    const LEAVE_OUT: ArchiveAnswers = ArchiveAnswers {
        blocked_items: BlockedItems::LeaveOut,
        allow_large: false,
    };

    /// The entries of a `.zip` that lists `names`. One that ends in `/` is a
    /// folder.
    fn entries(names: &[&str]) -> Vec<ZipEntryMeta> {
        names
            .iter()
            .enumerate()
            .map(|(index, listed)| {
                let (name, is_dir) = listed_name(listed);
                ZipEntryMeta {
                    index,
                    name,
                    is_dir,
                    declared_size: 1,
                    symlink: false,
                    blocked: None,
                }
            })
            .collect()
    }

    fn logicals(planned: &[PlannedZipEntry]) -> Vec<&str> {
        planned
            .iter()
            .map(|entry| match entry {
                PlannedZipEntry::Directory(logical) | PlannedZipEntry::File { logical, .. } => {
                    logical.as_str()
                }
                PlannedZipEntry::Settings { .. } => "<settings>",
                PlannedZipEntry::Effort { .. } => "<effort>",
                PlannedZipEntry::Workspace { .. } => "<workspace>",
            })
            .collect()
    }

    /// The plan of a `.zip` that lists `names` and was not marked as an
    /// export.
    fn plan(names: &[&str]) -> ZipPlan {
        plan_files_zip(&entries(names), false, None)
    }

    #[test]
    fn strips_one_shared_folder_and_skips_os_junk() {
        let plan = plan(&[
            "Notes/",
            "Notes/docs/hi.txt",
            "Notes/vault_settings.toml",
            "__MACOSX/Notes/._hi.txt",
            "Notes/.DS_Store",
        ]);
        assert_eq!(
            logicals(&plan.entries),
            ["docs/hi.txt", "vault_settings.toml"]
        );
    }

    #[test]
    fn a_zip_of_only_folders_still_has_its_one_outer_folder_removed() {
        assert!(plan(&["Notes/"]).entries.is_empty());
        let folders = plan(&["Notes/", "Notes/docs/", "Notes/docs/blank/"]);
        assert_eq!(logicals(&folders.entries), ["docs", "docs/blank"]);
    }

    #[test]
    fn the_meta_folder_is_read_only_beside_a_plain_text_exports_vault_folder() {
        let two_folder = plan(&[
            "Notes-plain-text/.upriv-meta/",
            "Notes-plain-text/.upriv-meta/vault_settings.toml",
            "Notes-plain-text/.upriv-meta/.upriv-workspace.json",
            "Notes-plain-text/.upriv-meta/README.md",
            "Notes-plain-text/.upriv-meta/unknown.txt",
            // A vault never holds the name, so inside the vault folder it is skipped.
            "Notes-plain-text/notes/.upriv-meta/vault_settings.toml",
            "Notes-plain-text/notes/docs/.upriv-meta/vault_settings.toml",
            "Notes-plain-text/notes/docs/hi.txt",
        ]);
        // Re-packed without the outer folder: `.upriv-meta/` at root beside the vault folder.
        let one_folder = plan(&[
            ".upriv-meta/",
            ".upriv-meta/vault_settings.toml",
            ".upriv-meta/.upriv-workspace.json",
            ".upriv-meta/README.md",
            "notes/.upriv-meta/vault_settings.toml",
            "notes/docs/hi.txt",
        ]);
        for exported in [two_folder, one_folder] {
            assert_eq!(
                logicals(&exported.entries),
                ["<settings>", "<workspace>", "docs/hi.txt"]
            );
        }
        // A zip of documents carries no settings: its `.upriv-meta/` stays out.
        let documents = plan(&[
            "Notes/.upriv-meta/vault_settings.toml",
            "Notes/docs/hi.txt",
            "Notes/readme.txt",
        ]);
        assert_eq!(logicals(&documents.entries), ["docs/hi.txt", "readme.txt"]);
    }

    #[test]
    fn a_plain_text_export_is_named_after_its_vault_folder() {
        let names = [
            "Notes-plain-text_2/",
            "Notes-plain-text_2/notes/",
            "Notes-plain-text_2/notes/docs/hi.txt",
        ];
        let exported = plan_files_zip(&entries(&names), true, None);
        assert_eq!(exported.vault_folder.as_deref(), Some("notes"));
        assert_eq!(logicals(&exported.entries), ["docs/hi.txt"]);
        // The same shape a person packed is documents, with no name of its own.
        let packed = plan(&names);
        assert_eq!(packed.vault_folder, None);
        assert_eq!(logicals(&packed.entries), ["notes", "notes/docs/hi.txt"]);
    }

    /// Settings a newer Upriv wrote are not used: the probe says so, and the
    /// vault takes the name of its package's vault folder.
    #[test]
    fn a_plain_text_export_with_newer_settings_carries_them_as_too_new() {
        let settings =
            b"format_version = 2\n[vault]\nid = \"notes\"\ndisplay_name = \"My notes\"\n";
        let zip = ZipBytes::holding(&[
            ("Notes-plain-text/.upriv-meta/vault_settings.toml", settings),
            ("Notes-plain-text/notes/hi.txt", b"hi"),
        ]);
        let probe = probe_import_zip_bytes(&zip.0).unwrap();
        assert_eq!(probe.kind, ImportProbeKind::FilesZip);
        assert_eq!(probe.settings, CarriedSettings::TooNew);
        assert_eq!(probe.vault_name.as_deref(), Some("notes"));
    }

    #[test]
    fn a_vault_copy_inside_a_plain_text_export_is_a_document() {
        for names in [
            [
                "Notes-plain-text/.upriv-meta/README.md",
                "Notes-plain-text/notes/store/header/vault.header",
            ],
            [".upriv-meta/README.md", "notes/store/header/vault.header"],
        ] {
            assert_eq!(find(members(&entries(&names))), Found::Files);
            let plan = plan(&names);
            assert_eq!(logicals(&plan.entries), ["store/header/vault.header"]);
        }
    }

    #[test]
    fn keeps_a_flat_zip() {
        let plan = plan(&["a.txt", "docs/b.txt"]);
        assert_eq!(logicals(&plan.entries), ["a.txt", "docs/b.txt"]);
    }

    #[test]
    fn names_are_made_portable_and_a_taken_one_takes_a_number() {
        let plan = plan(&[
            "Notes/../secret.txt",
            "Notes/.upriv-workspace.json",
            "Notes/upriv-seed.txt",
            "Notes/docs/.upriv-workspace.json",
            "Notes/a:b.txt",
            "Notes/a_b.txt",
            "Notes/x:y/",
            "Notes/x_y/c.txt",
            // One path the archive holds twice.
            "Notes/x_y/c.txt",
        ]);
        assert_eq!(
            logicals(&plan.entries),
            [
                "_/secret.txt",
                ".upriv-workspace_2.json",
                "upriv-seed_2.txt",
                "docs/.upriv-workspace_2.json",
                "a_b.txt",
                "a_b_2.txt",
                "x_y",
                "x_y/c.txt",
                "x_y/c_2.txt",
            ]
        );
        // `..`, `a:b.txt`, and `x:y`; a number is not a change of name.
        assert_eq!(plan.renamed, 3);
    }

    /// Make the vault `notes` from the `.zip` that `reader` reads.
    fn import_from(
        root: &DataFolder,
        reader: impl Read + Seek,
        len: u64,
        extras: ImportExtras<'_>,
        answers: ArchiveAnswers,
        job_id: &str,
    ) -> Result<ImportedVault> {
        let settings = quiet_settings("notes", "Notes");
        Job::run(job_id, JobKind::VaultImport, Some("notes"), |job| {
            import_reader(
                root, settings, PW, FAST_KDF, reader, len, extras, answers, job,
            )
        })
    }

    fn import(root: &DataFolder, zip: &ZipBytes, answers: ArchiveAnswers) -> Result<ImportedVault> {
        let len = zip.0.len() as u64;
        let extras = ImportExtras::default();
        import_from(
            root,
            Cursor::new(&zip.0),
            len,
            extras,
            answers,
            &test_job_id(),
        )
    }

    fn no_vault(root: &DataFolder) -> bool {
        !root.vault_dir("notes").unwrap().host_exists()
    }

    /// The files the vault `notes` holds, each of which reads.
    fn held(root: &DataFolder) -> BTreeMap<String, Vec<u8>> {
        vault_files(root, "notes", PW)
            .into_iter()
            .map(|(path, body)| (path, body.expect("a file that reads")))
            .collect()
    }

    fn files(expected: &[(&str, &[u8])]) -> BTreeMap<String, Vec<u8>> {
        expected
            .iter()
            .map(|(path, body)| (path.to_string(), body.to_vec()))
            .collect()
    }

    fn line(path: &str, reason: ImportBlockReason) -> ImportBlockedItem {
        ImportBlockedItem {
            path: path.to_string(),
            reason,
            files: None,
        }
    }

    #[test]
    fn import_streams_documents_into_a_new_vault() {
        let (_tmp, root) = data_folder_with(&[]);
        let zip = ZipBytes::holding(&[
            ("Notes/docs/hi.txt", b"hello-files"),
            ("Notes/vault_settings.toml", b"user-settings"),
            ("__MACOSX/._hi.txt", b"junk"),
        ]);
        import(&root, &zip, ArchiveAnswers::default()).unwrap();
        assert_eq!(
            held(&root),
            files(&[
                ("vault_settings.toml", b"user-settings"),
                ("docs/hi.txt", b"hello-files"),
            ])
        );
    }

    /// A file the drive cannot hold as one file is asked about, and the rest
    /// goes in without it; files it cannot hold together refuse the import.
    #[test]
    fn files_the_drive_cannot_hold_are_asked_about_before_a_vault_is_made() {
        let (_tmp, root) = data_folder_with(&[]);
        let big = vec![7u8; 200_000];
        let zip = ZipBytes::holding(&[("Notes/a.txt", b"alpha"), ("Notes/docs/big.bin", &big)]);
        let limit = 100_000;
        let asked = with_file_limit(limit, || import(&root, &zip, ArchiveAnswers::default()));
        assert!(
            matches!(&asked, Err(UprivError::ImportBlocked { count: 1, items, whole: false })
                if *items == [line("docs/big.bin", ImportBlockReason::TooLarge)]),
            "{asked:?}"
        );
        assert!(no_vault(&root));

        let small = ZipBytes::holding(&[("Notes/a.txt", b"alpha"), ("Notes/docs/b.txt", b"beta")]);
        let needed = stored_bytes(9, 2);
        let short = with_free_bytes(needed - 1, || {
            import(&root, &small, ArchiveAnswers::default())
        });
        assert!(
            matches!(short, Err(UprivError::ImportSpaceShort { needed: asked, .. }) if asked == needed),
            "{short:?}"
        );
        assert!(no_vault(&root));

        let imported = with_file_limit(limit, || import(&root, &zip, LEAVE_OUT)).unwrap();
        assert_eq!((imported.left_out, imported.unreadable.count), (1, 0));
        assert_eq!(held(&root), files(&[("a.txt", b"alpha")]));
    }

    /// The sizes a `.zip` lists say whether it asks first. An import that goes
    /// on holds each file to its own, so one with fewer bytes stays out.
    #[test]
    fn a_zip_that_unpacks_to_far_more_than_its_size_asks_before_a_vault_is_made() {
        let zip = ZipBytes::holding(&[("Notes/a.txt", b"alpha"), ("Notes/log.txt", b"a line")]);
        let import = |root: &DataFolder, listed: u32, allow_large| {
            // The five bytes of `a.txt` are part of what it lists.
            let zip = zip.clone().declare("log.txt", listed - 5);
            let answers = ArchiveAnswers {
                allow_large,
                ..Default::default()
            };
            with_free_bytes(u64::MAX, || import(root, &zip, answers))
        };
        let most = 1_000_000_000;
        let (_tmp, root) = data_folder_with(&[]);
        let asked = import(&root, most + 1, false);
        assert!(
            matches!(
                asked,
                Err(UprivError::ImportUnpacksLarge { packed, bytes: 1_000_000_001, files: 2 })
                    if packed == zip.0.len() as u64
            ),
            "{asked:?}"
        );
        assert!(no_vault(&root));

        for (listed, allow_large) in [(most, false), (most + 1, true)] {
            let (_tmp, root) = data_folder_with(&[]);
            let imported = import(&root, listed, allow_large).unwrap();
            assert_eq!(
                imported.unreadable.items,
                [line("log.txt", ImportBlockReason::Damaged)]
            );
            assert_eq!(held(&root), files(&[("a.txt", b"alpha")]));
        }
    }

    /// What the archive's own lists show is asked about before a vault is
    /// made, and the rest goes in without it.
    #[test]
    fn files_the_zip_reader_refuses_are_asked_about_and_the_rest_goes_in() {
        let (_tmp, root) = data_folder_with(&[]);
        let zip = ZipBytes::holding(&[
            ("Notes/a.txt", b"alpha"),
            ("Notes/damaged.txt", b"one"),
            ("Notes/locked.txt", b"two"),
            ("Notes/packed.txt", b"three"),
        ])
        .damage_header("damaged.txt")
        .lock("locked.txt")
        .pack_unsupported("packed.txt");
        let asked = import(&root, &zip, ArchiveAnswers::default());
        assert!(
            matches!(&asked, Err(UprivError::ImportBlocked { count: 3, items, whole: false })
            if *items == [
                line("damaged.txt", ImportBlockReason::Damaged),
                line("locked.txt", ImportBlockReason::Locked),
                line("packed.txt", ImportBlockReason::Unsupported),
            ]),
            "{asked:?}"
        );
        assert!(no_vault(&root));

        // The wizard shows it as any other `.zip`: one file reads.
        assert_eq!(
            probe_import_zip_bytes(&zip.0).unwrap(),
            ImportProbe::of(ImportProbeKind::FilesZip)
        );
        let imported = import(&root, &zip, LEAVE_OUT).unwrap();
        assert_eq!((imported.left_out, imported.unreadable.count), (3, 0));
        assert_eq!(held(&root), files(&[("a.txt", b"alpha")]));
    }

    #[test]
    fn a_zip_none_of_whose_files_can_be_read_is_refused_when_it_is_chosen() {
        let zip = ZipBytes::holding(&[("Notes/a.txt", b"alpha"), ("Notes/b.txt", b"beta")])
            .lock("a.txt")
            .lock("b.txt");
        let refused = probe_import_zip_bytes(&zip.0);
        assert!(
            matches!(refused, Err(UprivError::ImportArchiveInvalid { .. })),
            "{refused:?}"
        );
        // One of empty folders has no file to read, and brings them in.
        let folders = ZipBytes::holding(&[("Notes/docs/", b"")]);
        probe_import_zip_bytes(&folders.0).unwrap();
    }

    #[test]
    fn a_read_of_the_zips_own_file_that_fails_answers_that_failure() {
        let (_tmp, root) = data_folder_with(&[]);
        let zip = ZipBytes::holding(&[("Notes/a.txt", b"the entry's data")]);
        let len = zip.0.len() as u64;
        let data = zip.data("a.txt") as u64;
        let fenced =
            |at| WatchedSource::new(&zip, at, || Err(std::io::Error::other("the drive is gone")));
        // The end of the central directory, then the entry's data.
        for fence in [len - 22..len, data..data + 1] {
            let failed = import_from(
                &root,
                fenced(fence),
                len,
                ImportExtras::default(),
                ArchiveAnswers::default(),
                &test_job_id(),
            );
            assert!(matches!(failed, Err(UprivError::Io(_))), "{failed:?}");
            assert!(no_vault(&root));
        }
        let probed = probe_zip(fenced(len - 22..len), len);
        assert!(matches!(probed, Err(UprivError::Io(_))), "{probed:?}");
    }

    /// Data that fails once the copy has begun costs its own file. An archive
    /// whose every file fails is the archive's fault, and leaves no vault.
    #[test]
    fn a_damaged_file_stays_out_and_is_named_while_the_rest_goes_in() {
        let (_tmp, root) = data_folder_with(&[]);
        let zip = ZipBytes::holding(&[
            ("Notes/a.txt", b"alpha"),
            ("Notes/flipped.txt", b"its checksum fails"),
            ("Notes/longer.txt", b"more than four bytes"),
            ("Notes/z.txt", b"omega"),
        ])
        .damage("flipped.txt", 3)
        .declare("longer.txt", 4);
        let imported = import(&root, &zip, ArchiveAnswers::default()).unwrap();
        assert_eq!(imported.left_out, 0);
        assert_eq!(imported.unreadable.count, 2);
        assert_eq!(
            imported.unreadable.items,
            [
                line("flipped.txt", ImportBlockReason::Damaged),
                line("longer.txt", ImportBlockReason::Damaged),
            ]
        );
        assert_eq!(
            held(&root),
            files(&[("a.txt", b"alpha"), ("z.txt", b"omega")])
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_bad_sector_under_the_zip_costs_the_file_on_it() {
        let (tmp, root) = data_folder_with(&[]);
        let zip = ZipBytes::holding(&[
            ("Notes/a.txt", &[1; 5000]),
            ("Notes/b.txt", &[2; 10_000]),
            ("Notes/c.txt", &[3; 5000]),
        ]);
        let path = tmp.path().join("Notes.zip");
        std::fs::write(&path, &zip.0).unwrap();
        let middle = zip.data("b.txt") as u64 + 5000;
        let _bad = crate::host_fs::test_bad_sectors::bad_sector(&path, middle);
        let imported = import_logical_files_zip_path(
            &root,
            quiet_settings("notes", "Notes"),
            PW,
            FAST_KDF,
            &path,
            ImportExtras::default(),
            ArchiveAnswers::default(),
            &test_job_id(),
        )
        .unwrap();
        assert_eq!(
            imported.unreadable.items,
            [line("b.txt", ImportBlockReason::Damaged)]
        );
        assert_eq!(
            held(&root),
            files(&[("a.txt", &[1; 5000]), ("c.txt", &[3; 5000])])
        );
    }

    #[test]
    fn a_zip_whose_every_file_is_damaged_leaves_no_vault() {
        let (_tmp, root) = data_folder_with(&[]);
        let zip = ZipBytes::holding(&[("Notes/a.txt", b"alpha"), ("Notes/b.txt", b"beta")])
            .damage("a.txt", 0)
            .damage("b.txt", 0);
        let failed = import(&root, &zip, ArchiveAnswers::default());
        assert!(
            matches!(failed, Err(UprivError::ImportArchiveInvalid { .. })),
            "{failed:?}"
        );
        assert!(no_vault(&root));
    }

    #[test]
    fn a_stop_keeps_the_files_that_got_in() {
        let (_tmp, root) = data_folder_with(&[]);
        // Longer than one read, so the stop comes in the middle of it.
        let long = patterned(1 << 20, 1);
        let zip = ZipBytes::holding(&[("Notes/a.txt", b"alpha"), ("Notes/b.txt", &long)]);
        let len = zip.0.len() as u64;
        let data = zip.data("b.txt") as u64;
        let job_id = test_job_id();
        let stopping = WatchedSource::new(&zip, data..data + 1, || {
            wait_for_files(&root, "notes", 1);
            crate::session::stop_job(&job_id).unwrap();
            Ok(())
        });
        let stopped = import_from(
            &root,
            stopping,
            len,
            ImportExtras::default(),
            ArchiveAnswers::default(),
            &job_id,
        )
        .unwrap();
        assert!(stopped.stopped);
        // The file the stop cut short is not named as damaged.
        assert_eq!(stopped.unreadable.count, 0);
        assert_eq!(held(&root), files(&[("a.txt", b"alpha")]));
    }

    #[test]
    fn a_damaged_layout_leaves_the_vault_with_the_default() {
        let (_tmp, root) = data_folder_with(&[]);
        let layout = br#"{"format_version":1,"tabs":[]}"#;
        let zip = ZipBytes::holding(&[
            ("Notes-plain-text/.upriv-meta/.upriv-workspace.json", layout),
            ("Notes-plain-text/notes/hi.txt", b"hi"),
        ])
        .damage(".upriv-workspace.json", 5);
        let extras = ImportExtras {
            welcome: None,
            keep_workspace: true,
        };
        let len = zip.0.len() as u64;
        let imported = import_from(
            &root,
            Cursor::new(&zip.0),
            len,
            extras,
            ArchiveAnswers::default(),
            &test_job_id(),
        )
        .unwrap();
        assert_eq!((imported.left_out, imported.unreadable.count), (0, 0));
        assert_eq!(held(&root), files(&[("hi.txt", b"hi")]));
    }

    #[test]
    fn symlink_entries_are_skipped_and_the_rest_imports() {
        let (_tmp, root) = data_folder_with(&[]);
        let stored = FileOptions::default().compression_method(CompressionMethod::Stored);
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        zip.start_file("app/index.js", stored).unwrap();
        zip.write_all(b"console.log(1)").unwrap();
        for (link, target) in [
            ("app/node_modules/.bin/tsc", "../typescript/bin/tsc"),
            ("app/escape", "/etc/passwd"),
        ] {
            zip.add_symlink(link, target, stored).unwrap();
        }
        let zip = ZipBytes(zip.finish().unwrap().into_inner());
        assert_eq!(
            probe_import_zip_bytes(&zip.0).unwrap(),
            ImportProbe::of(ImportProbeKind::FilesZip)
        );
        import(&root, &zip, ArchiveAnswers::default()).unwrap();
        assert_eq!(held(&root), files(&[("index.js", b"console.log(1)")]));
    }

    /// The comment an export writes marks it, whatever its folders are named.
    #[test]
    fn a_plain_text_export_is_known_by_its_comment() {
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        zip.set_comment(PLAIN_ZIP_COMMENT);
        zip.start_file("Notes-plain-text/notes/hi.txt", FileOptions::default())
            .unwrap();
        zip.write_all(b"hi").unwrap();
        let probe = probe_import_zip_bytes(&zip.finish().unwrap().into_inner()).unwrap();
        assert_eq!(probe.vault_name.as_deref(), Some("notes"));
    }

    #[test]
    fn welcome_readme_is_added_only_when_the_root_has_none() {
        let (_tmp, root) = data_folder_with(&[]);
        let welcome = crate::vault::VaultWelcome {
            readme: "# Welcome\n",
            workspace: "{\"format_version\":1}\n",
        };
        let extras = ImportExtras {
            welcome: Some(welcome),
            keep_workspace: false,
        };
        for (id, file, welcomed) in [
            ("plain", "Notes/docs/hi.txt", true),
            ("own", "Notes/readme.md", false),
        ] {
            let zip = ZipBytes::holding(&[(file, b"mine")]);
            let settings = quiet_settings(id, id);
            import_logical_files_zip(
                &root,
                settings,
                PW,
                FAST_KDF,
                &zip.0,
                extras,
                &test_job_id(),
            )
            .unwrap();
            crate::open_vault(&root, id, PW).unwrap();
            let read = |path: &str| crate::vault::fs::fs_read_file(&root, id, path);
            let layout = read("/.upriv-workspace.json").unwrap();
            if welcomed {
                assert_eq!(read("/README.md").unwrap(), welcome.readme.as_bytes());
                assert_eq!(layout, welcome.workspace.as_bytes());
            } else {
                assert_eq!(read("/readme.md").unwrap(), b"mine");
                assert!(read("/README.md").is_err());
                assert!(layout.is_empty());
            }
            crate::close_vault(&root, id).unwrap();
        }
    }
}
