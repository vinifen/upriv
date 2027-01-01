//! Move only to a destination resolved from this device's configured chain.
//! Each item commits independently. On one drive a move is a rename, and
//! nothing is left to erase. Where the system refuses that, as it does between
//! two drives, the zip is copied and compared. Stop before publication keeps
//! the original; after it, the original goes as a delete of that backup would,
//! by the vault's Overwriting mode, and what a stop or a crash leaves of it is
//! an unfinished delete the Backups window continues. The copy holds the two
//! zips ([`BackupReadGuard`]) and not the vault, which opens and closes
//! meanwhile.
use super::super::release::overwrite_mode;
use super::*;
use crate::folder_list::ChoiceName;
use crate::host_fs as fs;
use crate::runtime_state::PartialIdentity;
use std::io::{Read, Write};

/// A folder of this device's lists that can take a vault's backups.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct BackupDestination {
    /// The folder that holds the vault's zips there, which [`move_backups`]
    /// takes.
    #[serde(serialize_with = "crate::host_fs::serialize_path")]
    pub path: PathBuf,
    /// The choice, as its list names it.
    pub choice: ChoiceName,
    /// The folder the person added to the list. `None` for the default folder.
    pub folder: Option<String>,
}

/// The folders this device's lists offer for `id`'s backups, in the order a
/// backup tries them, each once.
pub fn backup_destinations(root: &DataFolder, id: &str) -> Result<Vec<BackupDestination>> {
    let vault = root.vault_dir(id)?;
    let mut seen = HashSet::new();
    Ok(reachable_targets(root, id, &vault)
        .into_iter()
        .filter(|(target, _)| seen.insert(target.dir.clone()))
        .map(|(target, _)| BackupDestination {
            choice: target.place.choice_name(),
            folder: (!target.is_default()).then(|| crate::host_fs::path_text(&target.base)),
            path: target.dir,
        })
        .collect())
}

pub fn move_backups(
    root: &DataFolder,
    id: &str,
    keys: &[String],
    destination: &Path,
    job_id: &str,
) -> Result<()> {
    let destination = &fs::exact_path(destination);
    Job::run(job_id, JobKind::BackupMove, Some(id), |job| {
        let mut unique = HashSet::new();
        let mut sources = Vec::new();
        let mut bytes = 0u64;
        for key in keys {
            job.ensure_running()?;
            let path = locate_backup_zip(root, id, key)?;
            if unique.insert(path.clone()) {
                let len = fs::symlink_metadata(&path)?.len();
                bytes = bytes.saturating_add(len);
                sources.push((key, path, len));
            }
        }
        let mode = overwrite_mode(&root.vault_dir(id)?);
        // Every byte is copied, then compared; `all` then overwrites it.
        let passes = if mode == DeleteMode::All { 3 } else { 2 };
        job.set_total(bytes.saturating_mul(passes));
        for (key, src, len) in sources {
            job.ensure_running()?;
            let copy = with_backups_settled(root, id, |vault| {
                begin_move(root, id, vault, key, &src, destination)
            })?;
            let Some(mut copy) = copy else {
                job.advance(len.saturating_mul(passes));
                continue;
            };
            let moved = copy
                .fill(&src, job)
                .and_then(|()| with_backups_settled(root, id, |vault| copy.publish(vault, mode)));
            let original = match moved {
                Ok(original) => original,
                Err(error) => {
                    let vault = root.vault_dir(id)?;
                    let _ = with_vault_dir_lock(&vault, || {
                        copy.clear(&vault);
                        Ok(())
                    });
                    return Err(error);
                }
            };
            // A job of its own, so the move's bar stays as it is.
            let erase = Job::stopped_by(job.stop_flag());
            let erased = erase.settle(erase_targets(&original, &erase));
            with_backups_settled(root, id, |vault| drop_records(vault, id, &original))?;
            erased?;
            if mode == DeleteMode::All {
                job.advance(copy.len);
            }
        }
        Ok(())
    })
}

/// One backup on its way to another folder.
pub(super) struct Copy<'a> {
    id: &'a str,
    key: BackupKey<'a>,
    /// The backup folder that holds the original.
    source_dir: PathBuf,
    src: PathBuf,
    source_id: PartialIdentity,
    /// The vault's folder in the destination, and the folder of the list
    /// that holds it.
    destination: &'a Path,
    base: PathBuf,
    partial: PathBuf,
    dest: PathBuf,
    proof: PartialIdentity,
    written_at: String,
    len: u64,
    /// The original and the copy, open until the copy is whole.
    files: Option<(fs::File, fs::File)>,
    reading: Option<BackupReadGuard>,
}

/// Check both ends, then rename the backup into its folder, or record a copy
/// and hold its two files. `None` when the backup is in that folder: it was, or
/// the rename put it there.
pub(super) fn begin_move<'a>(
    root: &DataFolder,
    id: &'a str,
    vault: &Path,
    key: &'a str,
    src: &Path,
    destination: &'a Path,
) -> Result<Option<Copy<'a>>> {
    let (target, _) = reachable_targets(root, id, vault)
        .into_iter()
        .find(|(target, _)| target.dir == destination)
        .ok_or(UprivError::BackupUnavailable(FolderState::Refused))?;
    let parsed = parse_backup_key(key)?;
    let source_dir = backups_of(src).expect("a located backup is in a backup folder");
    check_backup_dirs(source_dir)?;
    if source_dir == destination {
        return Ok(None);
    }
    if locate_backup_zip(root, id, key)? != src
        || !holds_backup_of(src, &vault.join(STORE_DIR_NAME))
    {
        return Err(UprivError::VaultPathNotFound(key.to_owned()));
    }
    ensure_backups_free(vault, &[src.to_owned()])?;
    let (input, metadata) =
        crate::paths::open_nofollow_with_metadata(src, PartialIdentity::identity_mode(src))?;
    let status = check_target(
        &target,
        Some(metadata.len()),
        FOLDER_STATUS_CHECK_LIMIT,
        &|| false,
    );
    // A rename takes no room.
    let fits = !matches!(status, FolderState::NoRoom | FolderState::FileTooLarge);
    if fits && !status.is_ok() {
        return Err(UprivError::BackupUnavailable(status));
    }
    check_backup_dirs(destination)?;
    let base = target.base.clone();
    if !destination.starts_with(&base) {
        return Err(UprivError::BackupUnavailable(FolderState::Refused));
    }
    let folder_file = ready_upriv_folder(&target, &targets(root, id, vault));
    if let (Some(file), Some(row)) = (&folder_file, target.place.listed()) {
        keep_folder_file(root, vault, ListKind::BackupFolder, row, file);
    }
    let out = make_zips_dir(destination, parsed.saved)?;
    check_backup_dirs(destination)?;
    let written_at =
        backup_written_at(src)?.ok_or_else(|| UprivError::VaultPathNotFound(key.to_owned()))?;
    let place = ZipPlace {
        base: &target.base,
        backups: destination,
        folder_id: folder_file.as_ref().map(|file| file.id.as_str()),
    };
    discard_listed_partials(vault, destination, place.folder_id);
    if rename_there(vault, id, &parsed, src, &written_at, &place, &out)? {
        return Ok(None);
    }
    if !fits {
        return Err(UprivError::BackupUnavailable(status));
    }
    let source_id = PartialIdentity::capture(src, &input)?;
    let name = free_name(vault, id, destination, parsed.file)?;
    let partial = out.join(format!("{name}.partial"));
    let file = crate::paths::open_nofollow(&partial, crate::paths::NofollowMode::CreateNew)?;
    let proof = PartialIdentity::capture(&partial, &file)?;
    let mut copy = Copy {
        id,
        key: parsed,
        source_dir: source_dir.to_owned(),
        src: src.to_owned(),
        source_id,
        destination,
        base,
        dest: out.join(&name),
        proof,
        written_at,
        len: metadata.len(),
        files: Some((input, file)),
        reading: None,
        partial,
    };
    let written_at = copy.written_at.clone();
    let held = held_by_zip(vault, &copy.key, &copy.source_dir, &written_at)
        .and_then(|holds| {
            list_written_zip(vault, id, &place, &name, written_at, holds, &copy.proof)
        })
        .and_then(|()| BackupReadGuard::enter(vault, vec![src.to_owned(), copy.partial.clone()]));
    match held {
        Ok(reading) => {
            copy.reading = Some(reading);
            Ok(Some(copy))
        }
        Err(error) => {
            copy.clear(vault);
            Err(error)
        }
    }
}

/// Move the backup `src` into `out`, a zips folder of `place`, by a rename
/// alone, and have its record follow. `false` when the system refuses it, as
/// it does between two drives: nothing moved. No record says so before the
/// rename, since what a record of an unfinished zip names is removed. When the
/// record cannot follow, the zip goes back; one that follows but may not be on
/// the disk keeps it there. A crash in between leaves it in its
/// new folder, rotated by nothing, and listed once that folder is in use or
/// holds another zip on record.
fn rename_there(
    vault: &Path,
    id: &str,
    key: &BackupKey<'_>,
    src: &Path,
    written_at: &str,
    place: &ZipPlace<'_>,
    out: &Path,
) -> Result<bool> {
    if fs::is_bridge_path(src) || fs::is_bridge_path(out) {
        return Ok(false);
    }
    #[cfg(test)]
    if OTHER_DRIVE.get() {
        return Ok(false);
    }
    let mut renames = Renames::default();
    let moved = rename_to_free(&mut renames, vault, id, src, place.backups, out, key.file);
    let Ok(name) = moved else {
        return Ok(false);
    };
    renames.names_changed_below(place.base, &out.join(&name));
    // The record names the zip where it is, on the disk by that name or not.
    let flushed = renames.flush();
    let source_dir = backups_of(src).expect("a located backup is in a backup folder");
    let mut reference = String::new();
    let followed = update_vault_persistence(vault, id, |saved| {
        let recorded = find_record(saved, vault, key, source_dir, written_at);
        let folder = place.reference(saved, vault);
        reference.clone_from(&folder);
        let name = name.clone();
        match recorded {
            Some(at) => {
                let zip = &mut saved.backups_written[at];
                (zip.name, zip.folder, zip.pending) = (name, folder, None);
            }
            None => saved.backups_written.push(WrittenZip {
                written_at: written_at.to_owned(),
                pending: None,
                name,
                folder,
                index_hash: None,
                damaged: Vec::new(),
            }),
        }
        saved.drop_empty_folders();
    });
    if let Err(error) = followed {
        let is_named_there = load_vault_persistence(vault).is_ok_and(|saved| {
            saved.is_some_and(|saved| {
                let mut zips = saved.backups_written.iter();
                zips.any(|zip| zip.name == name && zip.folder == reference)
            })
        });
        if !is_named_there && renames.rename(&out.join(&name), src).is_ok() {
            let _ = renames.flush();
        }
        return Err(error);
    }
    flushed.map(|()| true)
}

#[cfg(test)]
thread_local! {
    static OTHER_DRIVE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Run `work` as where every backup folder is on a drive of its own.
#[cfg(test)]
pub(in crate::vault) fn with_other_drives<T>(work: impl FnOnce() -> T) -> T {
    OTHER_DRIVE.set(true);
    let done = work();
    OTHER_DRIVE.set(false);
    done
}

/// Which record of `saved` is of the backup `key`, a zip of `source_dir`
/// written at `written_at`.
fn find_record(
    saved: &VaultPersistence,
    vault: &Path,
    key: &BackupKey<'_>,
    source_dir: &Path,
    written_at: &str,
) -> Option<usize> {
    let refs = folder_refs(vault, Some(saved), key.folder, source_dir);
    saved.backups_written.iter().position(|zip| {
        zip.name == key.file && zip.written_at == written_at && refs.contains(&zip.folder)
    })
}

/// What the record of the backup `key`, a zip of `source_dir` written at
/// `written_at`, says it holds: its copy holds the same.
fn held_by_zip(
    vault: &Path,
    key: &BackupKey<'_>,
    source_dir: &Path,
    written_at: &str,
) -> Result<ZipHolds> {
    let Some(mut saved) = load_vault_persistence(vault)? else {
        return Ok(ZipHolds::default());
    };
    let recorded = find_record(&saved, vault, key, source_dir, written_at);
    Ok(recorded.map_or_else(ZipHolds::default, |at| {
        let zip = saved.backups_written.swap_remove(at);
        ZipHolds {
            tree: zip.index_hash,
            damaged: zip.damaged,
        }
    }))
}

impl Copy<'_> {
    /// Copy every byte, put it on the disk, and compare it with the original.
    pub(super) fn fill(&mut self, src: &Path, job: &Job) -> Result<()> {
        let (mut input, mut file) = self.files.take().expect("a copy is filled once");
        let mut buf = vec![0; 1024 * 1024];
        loop {
            job.ensure_running()?;
            let n = input.read(&mut buf)?;
            if n == 0 {
                break;
            }
            file.write_all(&buf[..n])?;
            job.advance(n as u64);
        }
        file.sync_all()?;
        drop(file);
        verify_copy(src, &self.partial, self.len, job)?;
        job.ensure_running()
    }

    /// Give the copy its name, then set the original aside as a delete of it
    /// would, recorded first. Returns the original for its erase.
    pub(super) fn publish(&mut self, vault: &Path, mode: DeleteMode) -> Result<[Target; 1]> {
        // Nothing else takes a hold of the original while the lock is held.
        // The copy stays held, so the vault keeps its name and its folder
        // until the original's records are dropped.
        if let Some(reading) = &mut self.reading {
            reading.release(&self.src);
        }
        ensure_backups_free(vault, std::slice::from_ref(&self.src))?;
        self.unchanged(&self.partial)?;
        let mut renames = Renames::default();
        renames.rename(&self.partial, &self.dest).map_err(refused)?;
        renames.names_changed_below(&self.base, &self.dest);
        renames.flush()?;
        // The copy takes the place of the original in the order rotation
        // goes by.
        update_vault_persistence(vault, self.id, |saved| {
            let ours = |zip: &WrittenZip| zip.pending.as_ref() == Some(&self.proof);
            let Some(copy) = saved.backups_written.iter().position(ours) else {
                return;
            };
            let mut copy = saved.backups_written.remove(copy);
            copy.pending = None;
            let at = find_record(saved, vault, &self.key, &self.source_dir, &self.written_at);
            let at = at.unwrap_or(saved.backups_written.len());
            saved.backups_written.insert(at, copy);
        })?;
        self.unchanged(&self.dest)?;
        let mut original = [Target {
            base: self.source_dir.clone(),
            record: DeletingZip {
                written_at: Some(self.written_at.clone()),
                name: self.key.file.to_owned(),
                folder: self.key.folder.to_owned(),
                saved: self.key.saved,
                overwrite: mode,
            },
            new: true,
        }];
        update_vault_persistence(vault, self.id, |saved| {
            record_targets(saved, &mut original);
        })?;
        set_targets_aside(&original)?;
        Ok(original)
    }

    /// Both files are the ones the copy began with, in folders of Upriv's.
    fn unchanged(&self, copy: &Path) -> Result<()> {
        if !self.proof.matches(copy) || !self.source_id.matches(&self.src) {
            return Err(std::io::Error::from(std::io::ErrorKind::InvalidData).into());
        }
        check_backup_dirs(self.destination)?;
        check_backup_dirs(&self.source_dir)
    }

    /// Remove a copy that got no name, and its record.
    fn clear(&mut self, vault: &Path) {
        self.files = None;
        self.reading = None;
        if self.proof.matches(&self.partial) {
            let work = partial_work(self.key.saved);
            clear_backup_partial(vault, &self.partial, work, &self.proof, true);
        }
    }
}

fn verify_copy(src: &Path, partial: &Path, len: u64, job: &Job) -> Result<()> {
    let (mut a, ma) = super::super::zip_io::open_regular_nofollow(src)?;
    let (mut b, mb) = super::super::zip_io::open_regular_nofollow(partial)?;
    let invalid = || std::io::Error::from(std::io::ErrorKind::InvalidData);
    if ma.len() != len || mb.len() != len {
        return Err(invalid().into());
    }
    let mut left = len;
    let mut x = vec![0; 1024 * 1024];
    let mut y = x.clone();
    while left > 0 {
        job.ensure_running()?;
        let n = left.min(x.len() as u64) as usize;
        a.read_exact(&mut x[..n])?;
        b.read_exact(&mut y[..n])?;
        if x[..n] != y[..n] {
            return Err(invalid().into());
        }
        job.advance(n as u64);
        left -= n as u64;
    }
    Ok(())
}

/// Rename `src` into `out`, a zips folder of `backups`, as `file` or, while
/// something there has that name, as the next free one: the name it took.
pub(super) fn rename_to_free(
    renames: &mut Renames,
    vault: &Path,
    id: &str,
    src: &Path,
    backups: &Path,
    out: &Path,
    file: &str,
) -> Result<String> {
    let mut name = free_name(vault, id, backups, file)?;
    while let Err(error) = renames.rename(src, &out.join(&name)) {
        if error.kind() != std::io::ErrorKind::AlreadyExists {
            return Err(refused(error));
        }
        let next = free_name(vault, id, backups, file)?;
        if next == name {
            return Err(error.into());
        }
        name = next;
    }
    Ok(name)
}

fn free_name(vault: &Path, id: &str, backups: &Path, file: &str) -> Result<String> {
    let room = NameRoom::of(backups);
    let mut used = HashSet::new();
    for (dir, _) in zips_dirs(backups) {
        match fs::read_dir(&dir) {
            Ok(entries) => {
                for entry in entries {
                    let name = entry?.file_name().to_string_lossy().to_lowercase();
                    let zip = name
                        .strip_suffix(SET_ASIDE_SUFFIX)
                        .or_else(|| name.strip_suffix(".partial"));
                    used.insert(zip.unwrap_or(&name).to_owned());
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            Err(e) => return Err(e.into()),
        }
    }
    if !used.contains(&file.to_lowercase()) {
        return Ok(file.to_owned());
    }
    if let Some(stamp) = unnamed_stamp(file) {
        let free = unused_backup_stamp(backups, &listed_stamps(vault), next_stamp(&stamp))?;
        return backup_zip_filename(&room, &free, id);
    }
    let mut candidate = named_candidates(&room, file.trim_end_matches(".zip"), file);
    for i in 1..=used.len() {
        let name = candidate(i)?;
        if !used.contains(&name.to_lowercase()) {
            return Ok(name);
        }
    }
    Err(UprivError::BackupNameTooLong)
}
