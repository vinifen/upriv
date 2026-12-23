//! Move only to a destination resolved from this device's configured chain.
//! Each item commits independently. Stop before publication keeps the original.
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
    pub path: PathBuf,
    /// The choice, as its list names it.
    pub choice: ChoiceName,
    /// The folder the person added to the list. `None` for the default path.
    pub folder: Option<String>,
}

/// The folders this device's lists offer for `id`'s backups, in the order a
/// failover tries them, each once.
pub fn backup_destinations(root: &DataFolder, id: &str) -> Result<Vec<BackupDestination>> {
    let vault = root.vault_dir(id)?;
    let mut seen = HashSet::new();
    Ok(targets(root, id, &vault)
        .chain
        .into_iter()
        .filter(|target| seen.insert(target.dir.clone()))
        .map(|target| BackupDestination {
            choice: target.place.choice_name(),
            folder: target.place.row_path().map(str::to_owned),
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
    move_with_sync(root, id, keys, destination, job_id, sync_dir)
}

pub(super) fn move_with_sync(
    root: &DataFolder,
    id: &str,
    keys: &[String],
    destination: &Path,
    job_id: &str,
    mut sync: impl FnMut(&Path) -> Result<()>,
) -> Result<()> {
    Job::run(job_id, JobKind::BackupMove, Some(id), |job| {
        let mut unique = HashSet::new();
        let mut sources = Vec::new();
        let mut bytes = 0u64;
        for key in keys {
            job.ensure_running()?;
            let path = locate_backup_zip(root, id, key)?;
            if unique.insert(path.clone()) {
                bytes = bytes.saturating_add(fs::symlink_metadata(&path)?.len());
                sources.push((key, path));
            }
        }
        job.set_total(bytes.saturating_mul(2));
        for (key, src) in sources {
            job.ensure_running()?;
            with_backups_settled(root, id, |vault| {
                let target = targets(root, id, vault)
                    .chain
                    .into_iter()
                    .find(|t| t.dir == destination)
                    .ok_or(UprivError::BackupUnavailable(FolderState::Refused))?;
                let parsed = parse_backup_key(key)?;
                let source_parent = src.parent().expect("located backup");
                let source_dir = if parsed.saved {
                    source_parent.parent().expect("saves folder")
                } else {
                    source_parent
                };
                check_backup_dirs(source_dir)?;
                let out = if parsed.saved {
                    destination.join(SAVES_DIR)
                } else {
                    destination.to_owned()
                };
                if src.parent() == Some(&out) {
                    return Ok(());
                }
                if locate_backup_zip(root, id, key)? != src
                    || !holds_backup_of(&src, &vault.join(STORE_DIR_NAME))
                {
                    return Err(UprivError::VaultPathNotFound(key.clone()));
                }
                ensure_backups_not_read(vault, std::slice::from_ref(&src))?;
                let (input, metadata) = crate::paths::open_nofollow_with_metadata(
                    &src,
                    PartialIdentity::identity_mode(&src),
                )?;
                let status = check_target(
                    vault,
                    &target,
                    Some(metadata.len()),
                    FOLDER_STATUS_CHECK_LIMIT,
                );
                if !status.is_ok() {
                    return Err(UprivError::BackupUnavailable(status));
                }
                check_backup_dirs(destination)?;
                let row = target.place.row_folder();
                let base = row.as_deref().unwrap_or(root.root());
                if !out.starts_with(base) {
                    return Err(UprivError::BackupUnavailable(FolderState::Refused));
                }
                fs::create_dir_all_private(&out)?;
                check_backup_dirs(destination)?;
                let source_id = PartialIdentity::capture(&src, &input)?;
                let name = free_name(vault, id, destination, parsed.file)?;
                let partial = out.join(format!("{name}.partial"));
                let dest = out.join(&name);
                let mut file =
                    crate::paths::open_nofollow(&partial, crate::paths::NofollowMode::CreateNew)?;
                let proof = PartialIdentity::capture(&partial, &file)?;
                let mut recorded = false;
                let result = (|| {
                    list_written_zip(vault, id, destination, &name, &proof)?;
                    recorded = true;
                    let mut input = input;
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
                    drop(input);
                    verify_copy(&src, &partial, metadata.len(), job)?;
                    job.ensure_running()?;
                    if !proof.matches(&partial) || !source_id.matches(&src) {
                        return Err(std::io::Error::from(std::io::ErrorKind::InvalidData).into());
                    }
                    check_backup_dirs(destination)?;
                    fs::rename_no_replace(&partial, &dest)?;
                    // Each parent holds the name of its child. Include the
                    // configured base even on retry: an earlier attempt may
                    // have created directories without flushing their names.
                    for dir in out.ancestors() {
                        sync(dir)?;
                        if dir == base {
                            break;
                        }
                    }
                    update_vault_persistence(vault, id, |saved| {
                        for zip in &mut saved.backups_written {
                            if zip.pending.as_ref() == Some(&proof) {
                                zip.pending = None;
                            }
                        }
                    })?;
                    if !proof.matches(&dest) || !source_id.matches(&src) {
                        return Err(std::io::Error::from(std::io::ErrorKind::InvalidData).into());
                    }
                    check_backup_dirs(destination)?;
                    check_backup_dirs(source_dir)?;
                    fs::remove_file(&src)?;
                    sync(source_parent)?;
                    update_vault_persistence(vault, id, |saved| {
                        saved
                            .backups_written
                            .retain(|w| w.folder != parsed.folder || w.name != parsed.file);
                        saved.last_backups.retain(|_, w| {
                            w.folder.as_deref() != Some(parsed.folder)
                                || w.name.as_deref() != Some(parsed.file)
                        });
                        saved.drop_empty_folders();
                    })
                })();
                if result.is_err() && proof.matches(&partial) {
                    clear_backup_partial(
                        vault,
                        &partial,
                        if parsed.saved {
                            PartialWork::BackupWrite
                        } else {
                            PartialWork::Backup
                        },
                        &proof,
                        recorded,
                    );
                }
                result
            })?;
        }
        Ok(())
    })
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

fn free_name(vault: &Path, id: &str, base: &Path, file: &str) -> Result<String> {
    let saves = base.join(SAVES_DIR);
    let room = NameRoom::in_saves(&saves);
    let mut used = HashSet::new();
    for dir in [base, saves.as_path()] {
        match fs::read_dir(dir) {
            Ok(entries) => {
                for entry in entries {
                    let name = entry?.file_name().to_string_lossy().to_lowercase();
                    used.insert(name.trim_end_matches(".deleting").to_owned());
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
        let free = unused_backup_stamp(base, &listed_stamps(vault), next_stamp(&stamp))?;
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
