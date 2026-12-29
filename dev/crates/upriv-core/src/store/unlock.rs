//! The unlock: every caller opens a store through [`unlock`], with one rule.
//!
//! 1. Both header files are read. The typed password is tried on their
//!    blocks, newest generation first, one Argon2 derive per distinct salt
//!    and cost (the caller holds the unlock gate).
//! 2. For each block that opens, the index files are tried with the pairs
//!    that block may use: its own; for a `change` block, also its header's
//!    top block's, since the index stays under that pair until a password
//!    change seals its first batch. The first block that opens an index is
//!    the vault's header.
//! 3. A pending change is decided first: when the block that decides (the one
//!    that opened an index, or the newest that opened when none did) comes
//!    from a header file that holds `change`, the answer is
//!    [`Unlock::Pending`] and the password change settles it. Otherwise:
//!
//! | What the password opens | Answer | Written |
//! |---|---|---|
//! | A block and an index | [`Unlock::Steady`] | The other header and index files, when they differ |
//! | A block, no index, no sampled key copy newer | `vault_index_unreadable` | Nothing |
//! | A block, no index, a newer sampled key copy, which the password opens | `vault_header_unreadable` | Nothing |
//! | A block, no index, a newer sampled key copy, the rest | `password_outdated` | Nothing |
//! | No block, a sampled key copy that says the header is damaged or older | `vault_header_unreadable` | Nothing |
//! | No block, a sampled key copy behind the header | `password_outdated` | Nothing |
//! | No block and no sampled key copy | `wrong_password` | Nothing |
//! | No header file reads | `vault_header_unreadable` | Nothing |
//!
//! Only a failed unlock samples: up to [`SAMPLED_BLOBS`] blobs of `data/`
//! that carry a key copy ([`super::key_copy`]). A key copy is newer when it
//! carries this vault's content identity and a generation above the header's.
//! A pass that has not ended leaves key copies behind the header, never above
//! it. Nothing is written before a header and an index open together.
//!
//! The header says the store's number, so a key copy with another one is
//! damaged. Only with both header files lost do the key copies say it: most
//! of them at a higher number need a newer Upriv
//! ([`UprivError::FileTooNew`]).

use std::path::{Path, PathBuf};

use super::header::{
    read_header_files, refuse_newer_header, HeaderBlock, HeaderKdf, HeaderRead, HeaderSlot,
    VaultHeader,
};
use super::index::{load_index_files, IndexPair, LoadedIndex, VaultIndex, DATA_DIR_NAME};
use super::kdf::Kek;
use super::key_copy::{read_key_copy, read_prefix, KeyCopyPrefix};
use super::keys::Keyring;
use super::log_store_event;
use crate::error::{Result, UprivError};
use crate::vault::wipe::{CopyPart, PreviousCopies};

/// Most blobs a failed unlock reads the key copy of.
pub(crate) const SAMPLED_BLOBS: usize = 4;

/// What the typed password opened.
pub(crate) enum Unlock {
    /// A header block and an index opened together.
    Steady(Unlocked),
    /// The vault's header holds a pending password change ([`PendingChange`]).
    Pending(PendingChange),
    /// A block of a steady header opened, no index did, and no sampled blob
    /// is newer: the index is lost (`vault_index_unreadable`).
    IndexLost(IndexLost),
}

/// A steady header block whose index files do not open.
pub(crate) struct IndexLost {
    pub header: VaultHeader,
    pub keys: Keyring,
    pub kek: Kek,
    /// Why the index files were refused: [`UprivError::VaultIndexUnreadable`].
    pub why: UprivError,
}

/// A header block and an index that opened together.
pub(crate) struct Unlocked {
    /// The header file the block came from.
    pub header: VaultHeader,
    pub keys: Keyring,
    /// The block's KEK, for a header write under the same password and
    /// settings. Wiped when it drops.
    pub kek: Kek,
    pub index: VaultIndex,
    /// The hash of the index file that opened, which the primary index file
    /// holds once the unlock is done ([`super::index_file_hash`]).
    pub index_hash: String,
    /// The other header file or index file did not match and was written
    /// from this pair.
    pub repaired: bool,
}

/// Which block of a pending header the password opened.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PendingSide {
    /// The top block: the password from before the change.
    Top,
    /// `change`: the new password.
    Change,
}

/// A header that holds `change`, opened by one of its blocks.
pub(crate) struct PendingChange {
    /// The pending header.
    pub header: VaultHeader,
    pub side: PendingSide,
    /// The keys of the block that opened.
    pub keys: Keyring,
    pub kek: Kek,
    /// The index that opened with that block, when one did.
    pub index: Option<VaultIndex>,
}

/// One block of one header file, as the unlock tries it.
struct Candidate<'a> {
    slot: HeaderSlot,
    raw: &'a [u8],
    header: &'a VaultHeader,
    side: PendingSide,
    block: &'a HeaderBlock,
}

/// KEKs already derived for this unlock, by the settings they were derived
/// under, so blocks that share a salt and cost cost one derive.
struct Keks<'a> {
    password: &'a [u8],
    derived: Vec<(HeaderKdf, Kek)>,
}

impl Keks<'_> {
    /// The KEK already derived under the salt and cost of `kdf`.
    fn derived(&self, kdf: &HeaderKdf) -> Option<&Kek> {
        self.derived
            .iter()
            .find(|(seen, _)| seen.same_lock(kdf))
            .map(|(_, kek)| kek)
    }

    /// The KEK of `kdf`. `None` when its settings cannot derive one.
    fn of(&mut self, kdf: &HeaderKdf) -> Result<Option<Kek>> {
        if let Some(kek) = self.derived(kdf) {
            return Ok(Some(kek.clone()));
        }
        let kek = block_kek(kdf.derive_kek(self.password))?;
        if let Some(kek) = &kek {
            self.derived.push((kdf.clone(), kek.clone()));
        }
        Ok(kek)
    }

    /// The keyring of the key copy at the start of the blob at `path`, whose
    /// prefix names `kdf`, and its KEK. `None` when the password does not
    /// open it.
    fn open_copy(&mut self, path: &Path, kdf: &HeaderKdf) -> Result<Option<(Keyring, Kek)>> {
        let Some(kek) = self.of(kdf)? else {
            return Ok(None);
        };
        let keys = read_key_copy(path)?.and_then(|copy| copy.open(&kek).ok());
        Ok(keys.map(|keys| (keys, kek)))
    }
}

/// What a block's derive means for the unlock: a lack of RAM, or a derive
/// that could not run (its threads did not start), fails the unlock, so it
/// never reads as a wrong password and never counts for the unlock limit.
/// Any other error is a block whose settings derive nothing.
fn block_kek(derive: Result<Kek>) -> Result<Option<Kek>> {
    match derive {
        Ok(kek) => Ok(Some(kek)),
        Err(error @ (UprivError::InsufficientRam { .. } | UprivError::Io(_))) => Err(error),
        Err(_) => Ok(None),
    }
}

/// Unlock the store at `store_dir` with `password`, by the rule of the module
/// documentation. The caller holds the unlock gate and counts a failure for
/// the unlock limit. A twin file the unlock writes again replaces the old one
/// as `previous` says.
pub(crate) fn unlock(
    store_dir: &Path,
    password: &[u8],
    previous: PreviousCopies,
) -> Result<Unlock> {
    let files = read_header_files(store_dir);
    refuse_newer_header(&files)?;
    let parsed: Vec<(HeaderSlot, &[u8], &VaultHeader)> = files
        .iter()
        .filter_map(HeaderRead::present)
        .filter_map(|file| {
            let header = file.header.as_ref().ok()?;
            Some((file.slot, file.raw.as_slice(), header))
        })
        .collect();
    if parsed.is_empty() {
        let any_present = files.iter().any(|slot| slot.present().is_some());
        if !any_present {
            if let Some(error) = files.into_iter().find_map(HeaderRead::into_io_error) {
                return Err(error.into());
            }
        }
        return Err(UprivError::VaultHeaderUnreadable);
    }
    let mut candidates: Vec<Candidate<'_>> = Vec::new();
    for (slot, raw, header) in &parsed {
        candidates.push(Candidate {
            slot: *slot,
            raw,
            header,
            side: PendingSide::Top,
            block: &header.top,
        });
        if let Some(change) = &header.change {
            candidates.push(Candidate {
                slot: *slot,
                raw,
                header,
                side: PendingSide::Change,
                block: change,
            });
        }
    }
    // Newest first; on a tie, a block of a pending header, so the change
    // decides; then the primary.
    candidates.sort_by_key(|candidate| {
        (
            std::cmp::Reverse(candidate.block.generation),
            candidate.header.change.is_none(),
            candidate.slot != HeaderSlot::Primary,
        )
    });
    let mut keks = Keks {
        password,
        derived: Vec::new(),
    };
    // The newest block that opened, with why no index opened under it.
    let mut newest_opened: Option<(usize, Keyring, Kek, UprivError)> = None;
    for (at, candidate) in candidates.iter().enumerate() {
        let Some(kek) = keks.of(&candidate.block.kdf)? else {
            continue;
        };
        let Ok(keys) = Keyring::open(candidate.header.content_identity, candidate.block, &kek)
        else {
            continue;
        };
        match open_index(store_dir, candidate, &keys) {
            Ok(loaded) => {
                if candidate.header.change.is_some() {
                    return Ok(Unlock::Pending(PendingChange {
                        header: candidate.header.clone(),
                        side: candidate.side,
                        keys,
                        kek,
                        index: Some(loaded.index),
                    }));
                }
                let repaired = repair_header_twin(store_dir, candidate, &parsed, &files, previous)?
                    | loaded.repair_twin(store_dir, previous)?;
                return Ok(Unlock::Steady(Unlocked {
                    header: candidate.header.clone(),
                    keys,
                    kek,
                    index_hash: loaded.hash(),
                    index: loaded.index,
                    repaired,
                }));
            }
            Err(UprivError::Io(io)) => return Err(UprivError::Io(io)),
            Err(error) => {
                if newest_opened.is_none() {
                    newest_opened = Some((at, keys, kek, error));
                }
            }
        }
    }
    let Some((at, keys, kek, why)) = newest_opened else {
        let headers = parsed.iter().map(|(_, _, header)| *header);
        return Err(no_block_opened(store_dir, headers, &mut keks)?);
    };
    let candidate = &candidates[at];
    if candidate.header.change.is_some() {
        return Ok(Unlock::Pending(PendingChange {
            header: candidate.header.clone(),
            side: candidate.side,
            keys,
            kek,
            index: None,
        }));
    }
    refuse_older_header(candidate.header, sample(store_dir), &mut keks)?;
    Ok(Unlock::IndexLost(IndexLost {
        header: candidate.header.clone(),
        keys,
        kek,
        why,
    }))
}

/// The answer to a password that opened no block of `headers`. It may still
/// open the key copy of a sampled blob. That key copy is behind the header,
/// and the password an earlier one, when its generation is lower and neither
/// its salt and cost nor the change its password dates from (`since`) are the
/// header's. Otherwise the password is the vault's, and the header is damaged
/// or older than the files. The key copies under a salt and cost already
/// derived cost nothing. Of the others only the newest is tried, so an unlock
/// that fails runs one derive more at most.
fn no_block_opened<'a>(
    store_dir: &Path,
    headers: impl Iterator<Item = &'a VaultHeader> + Clone,
    keks: &mut Keks<'_>,
) -> Result<UprivError> {
    let newest = headers.clone().map(VaultHeader::newest_generation).max();
    let identity = headers.clone().next().map(|header| header.content_identity);
    let (derived, others): (Vec<_>, Vec<_>) = of_this_vault(sample(store_dir), identity)
        .into_iter()
        .partition(|(_, prefix)| keks.derived(&prefix.kdf).is_some());
    let other = others
        .into_iter()
        .max_by_key(|(_, prefix)| prefix.generation);
    let derived = derived.into_iter().map(|copy| (true, copy));
    for (same_lock, (path, prefix)) in derived.chain(other.map(|copy| (false, copy))) {
        let behind = !same_lock && Some(prefix.generation) < newest;
        let opened = match keks.open_copy(&path, &prefix.kdf) {
            // The header asked for less RAM: this is not what the unlock lacks.
            Err(UprivError::InsufficientRam { .. }) if behind => None,
            opened => opened?,
        };
        if let Some((keys, _)) = opened {
            let since = keys.since();
            let same_password = headers.clone().any(|header| header.top.since == since);
            return Ok(if behind && !same_password {
                UprivError::PasswordOutdated
            } else {
                UprivError::VaultHeaderUnreadable
            });
        }
    }
    Ok(UprivError::WrongPassword)
}

/// Refuse `header`, whose top block the password opened, when one of `copies`
/// is newer: [`UprivError::VaultHeaderUnreadable`] when the password opens
/// that key copy, since the header can come back from it, and
/// [`UprivError::PasswordOutdated`] when it does not. A key copy under the
/// header's own salt and cost that stays shut is damaged, not newer.
fn refuse_older_header(
    header: &VaultHeader,
    copies: Vec<(PathBuf, KeyCopyPrefix)>,
    keks: &mut Keks<'_>,
) -> Result<()> {
    let mut newer: Vec<_> = copies
        .into_iter()
        .filter(|(_, prefix)| {
            prefix.identity == header.content_identity && prefix.generation > header.top.generation
        })
        .collect();
    newer.sort_by_key(|(_, prefix)| std::cmp::Reverse(prefix.generation));
    for (path, prefix) in newer {
        if keks.open_copy(&path, &prefix.kdf)?.is_some() {
            return Err(UprivError::VaultHeaderUnreadable);
        }
        if !prefix.kdf.same_lock(&header.top.kdf) {
            return Err(UprivError::PasswordOutdated);
        }
    }
    Ok(())
}

/// Refuse the header of `lost` when a key copy of the store is newer
/// ([`refuse_older_header`]). Every blob is read, not a sample: a rebuild must
/// not seal a tree under a header older than one file.
pub(crate) fn refuse_header_behind_files(
    store_dir: &Path,
    lost: &IndexLost,
    password: &[u8],
) -> Result<()> {
    let mut keks = Keks {
        password,
        derived: vec![(lost.header.top.kdf.clone(), lost.kek.clone())],
    };
    refuse_older_header(&lost.header, key_copies(store_dir)?, &mut keks)
}

/// The index files under the pairs `candidate` may use: its own, and for a
/// `change` block also its header's top block's.
fn open_index(store_dir: &Path, candidate: &Candidate<'_>, keys: &Keyring) -> Result<LoadedIndex> {
    let mut pairs = vec![IndexPair::of(keys)?];
    if candidate.side == PendingSide::Change {
        pairs.extend(IndexPair::of_block(keys, &candidate.header.top));
    }
    let held = |id: super::keys::KeyId| keys.contains(id);
    load_index_files(store_dir, &pairs, &held)
}

/// Write the other header file from the one `candidate` came from when its
/// bytes differ or it is missing, the file it replaces going as `previous`
/// says. When the twin hit an I/O error (`EIO`, `EACCES`, …), leave it intact
/// rather than overwriting a possibly newer file. True when it was written.
fn repair_header_twin(
    store_dir: &Path,
    candidate: &Candidate<'_>,
    parsed: &[(HeaderSlot, &[u8], &VaultHeader)],
    files: &[HeaderRead; 2],
    previous: PreviousCopies,
) -> Result<bool> {
    let (twin, twin_slot_index) = match candidate.slot {
        HeaderSlot::Primary => (HeaderSlot::Copy, 1),
        HeaderSlot::Copy => (HeaderSlot::Primary, 0),
    };
    let fields = [("file", twin.file_name())];
    if files[twin_slot_index].is_io_error() {
        log_store_event(store_dir, "vault_header_twin_unreadable", &fields);
        return Ok(false);
    }
    let twin_raw = files[twin_slot_index]
        .present()
        .map(|file| file.raw.as_slice());
    if twin_raw == Some(candidate.raw) {
        return Ok(false);
    }
    debug_assert!(parsed.iter().any(|(slot, _, _)| *slot == candidate.slot));
    previous.write_alone(
        store_dir,
        &twin.path(store_dir),
        candidate.raw,
        CopyPart::Whole,
    )?;
    log_store_event(store_dir, "vault_header_restored", &fields);
    super::header::ensure_danger_notice(store_dir)?;
    Ok(true)
}

/// The key copy prefixes of up to [`SAMPLED_BLOBS`] blobs of `data/`, each
/// with its path, for an unlock whose header parses. A blob whose first bytes
/// are no key copy of this Upriv's number is skipped.
fn sample(store_dir: &Path) -> Vec<(PathBuf, KeyCopyPrefix)> {
    let mut found = Vec::new();
    let Ok(shards) = crate::host_fs::read_dir(store_dir.join(DATA_DIR_NAME)) else {
        return found;
    };
    for shard in shards.flatten() {
        let Ok(blobs) = crate::host_fs::read_dir(shard.path()) else {
            continue;
        };
        for blob in blobs.flatten() {
            let path = blob.path();
            if super::chunk::blob_file_id(&path).is_none() {
                continue;
            }
            if let Ok(Some(prefix)) = read_prefix(&path) {
                found.push((path, prefix));
                if found.len() == SAMPLED_BLOBS {
                    return found;
                }
            }
        }
    }
    found
}

/// The key copies of `copies` that carry `identity`, the vault's as its header
/// says it. When none does, that identity is damaged, and every one stays.
fn of_this_vault(
    mut copies: Vec<(PathBuf, KeyCopyPrefix)>,
    identity: Option<uuid::Uuid>,
) -> Vec<(PathBuf, KeyCopyPrefix)> {
    let ours = |copy: &(PathBuf, KeyCopyPrefix)| Some(copy.1.identity) == identity;
    if copies.iter().any(ours) {
        copies.retain(ours);
    }
    copies
}

/// Most groups of key copies, by salt and cost, a header restore tries the
/// password on.
const RESTORE_GROUPS: usize = 8;

/// A header with no index that opened under it: read back from the blobs'
/// key copies ([`restore_header`]), or a pending change's settled forward.
/// Its top block's keys, and the KEK that opened them.
pub(crate) struct OpenedHeader {
    pub header: VaultHeader,
    pub keys: Keyring,
    pub kek: Kek,
}

/// The key copy prefix of every blob of `data/` that carries one, with its
/// path. While a header file parses, a key copy at another number is damaged
/// and skipped. With none, a store most of whose key copies are at a higher
/// number is a newer Upriv's: [`UprivError::FileTooNew`] (kind `blob`), so a
/// rebuild over it writes nothing.
fn key_copies(store_dir: &Path) -> Result<Vec<(PathBuf, KeyCopyPrefix)>> {
    let mut copies = Vec::new();
    let mut newer = Vec::new();
    for (path, _) in super::record::list_blobs(store_dir)? {
        match read_prefix(&path) {
            Ok(Some(prefix)) => copies.push((path, prefix)),
            Ok(None) => {}
            Err(too_new) => newer.push(too_new),
        }
    }
    match newer.pop() {
        Some(too_new) if newer.len() >= copies.len() && header_identity(store_dir).is_none() => {
            Err(too_new)
        }
        _ => Ok(copies),
    }
}

/// The vault's content identity, as a header file that parses gives it.
fn header_identity(store_dir: &Path) -> Option<uuid::Uuid> {
    read_header_files(store_dir)
        .iter()
        .filter_map(HeaderRead::present)
        .find_map(|file| {
            file.header
                .as_ref()
                .ok()
                .map(|header| header.content_identity)
        })
}

/// The vault's content identity, read without the password: a header file
/// that parses gives it, else the first key copy of `data/` whose prefix
/// reads. Only when no header parses are blobs read, 76 bytes each, until
/// one answers; a key copy that does not read, or that a newer Upriv wrote,
/// is skipped. `None` when nothing of the store names one.
pub(crate) fn vault_identity(store_dir: &Path) -> Option<uuid::Uuid> {
    if let Some(identity) = header_identity(store_dir) {
        return Some(identity);
    }
    let shards = crate::host_fs::read_dir(store_dir.join(DATA_DIR_NAME)).ok()?;
    for shard in shards.flatten() {
        let Ok(blobs) = crate::host_fs::read_dir(shard.path()) else {
            continue;
        };
        for blob in blobs.flatten() {
            let path = blob.path();
            if super::chunk::blob_file_id(&path).is_none() {
                continue;
            }
            if let Ok(Some(prefix)) = read_prefix(&path) {
                return Some(prefix.identity);
            }
        }
    }
    None
}

/// Read the vault's header back from the key copies its blobs carry, for a
/// header that is lost, damaged, or older than the files. The copies are
/// those of the header's identity ([`of_this_vault`]), grouped by salt and
/// cost, and `password` is tried on the newest copy of each group, those of
/// the identity most blobs carry first, then from the highest generation
/// down, [`RESTORE_GROUPS`] at most: the first that opens holds the newest
/// unlock settings the password opens, so a restore never lands on a cost the
/// person replaced. The header takes a generation above every blob's and
/// every header file's. Nothing is written. [`UprivError::WrongPassword`]
/// when no group opens.
pub(crate) fn restore_header(store_dir: &Path, password: &[u8]) -> Result<OpenedHeader> {
    let copies = of_this_vault(key_copies(store_dir)?, header_identity(store_dir));
    let mut groups: Vec<&(PathBuf, KeyCopyPrefix)> = Vec::new();
    for copy in &copies {
        let prefix = &copy.1;
        match groups
            .iter_mut()
            .find(|(_, seen)| seen.identity == prefix.identity && seen.kdf.same_lock(&prefix.kdf))
        {
            Some(group) if group.1.generation < prefix.generation => *group = copy,
            Some(_) => {}
            None => groups.push(copy),
        }
    }
    let blobs_of = |identity| {
        let same = copies
            .iter()
            .filter(|(_, prefix)| prefix.identity == identity);
        same.count()
    };
    groups.sort_by_cached_key(|(_, prefix)| {
        std::cmp::Reverse((blobs_of(prefix.identity), prefix.generation))
    });
    let mut keks = Keks {
        password,
        derived: Vec::new(),
    };
    let on_disk = read_header_files(store_dir)
        .iter()
        .filter_map(HeaderRead::present)
        .filter_map(|file| {
            file.header
                .as_ref()
                .ok()
                .map(VaultHeader::newest_generation)
        })
        .max()
        .unwrap_or(0);
    let newest = copies
        .iter()
        .map(|(_, prefix)| prefix.generation)
        .max()
        .unwrap_or(0)
        .max(on_disk);
    for (path, prefix) in groups.into_iter().take(RESTORE_GROUPS) {
        let Some((found, kek)) = keks.open_copy(path, &prefix.kdf)? else {
            continue;
        };
        let generation = newest
            .checked_add(1)
            .ok_or(UprivError::VaultHeaderUnreadable)?;
        let keys = found.draft().seal(generation, prefix.kdf.clone(), &kek)?;
        let header = VaultHeader::new(prefix.identity, keys.block().clone());
        return Ok(OpenedHeader { header, keys, kek });
    }
    Err(UprivError::WrongPassword)
}

/// The tree of `store_dir` under the pair of `keys`, when an index file
/// opens with it. Nothing is written.
pub(crate) fn open_index_under(store_dir: &Path, keys: &Keyring) -> Result<VaultIndex> {
    let pairs = [IndexPair::of(keys)?];
    let held = |id: super::keys::KeyId| keys.contains(id);
    load_index_files(store_dir, &pairs, &held).map(|loaded| loaded.index)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::chunk::write_logical_file;
    use crate::store::index::{index_copy_path, index_path};
    use crate::store::{create_empty_store, flush_index, open_store};
    use crate::test_support::FAST_KDF;

    const PW: &[u8] = b"unlock-rule-ok";

    /// What stands in the place of a header or index file and is none reads as
    /// a missing file. The unlock writes that file again from its twin, and
    /// what was there goes aside whole.
    #[test]
    fn what_is_no_file_in_the_place_of_a_store_file_goes_aside_whole() {
        let folder: fn(&Path) = |path| {
            std::fs::create_dir(path).unwrap();
            std::fs::write(path.join("mine.txt"), b"mine").unwrap();
        };
        #[cfg(unix)]
        let link: fn(&Path) = |path| std::os::unix::fs::symlink("nowhere", path).unwrap();
        #[cfg(unix)]
        let pipe: fn(&Path) = |path| {
            use std::os::unix::ffi::OsStrExt;
            let path = std::ffi::CString::new(path.as_os_str().as_bytes()).unwrap();
            assert_eq!(unsafe { libc::mkfifo(path.as_ptr(), 0o600) }, 0);
        };
        let intruders = [
            folder,
            #[cfg(unix)]
            link,
            #[cfg(unix)]
            pipe,
        ];
        for put in intruders {
            let files: [fn(&Path) -> PathBuf; 4] = [
                |dir| VaultHeader::path(dir),
                |dir| VaultHeader::copy_path(dir),
                |dir| index_path(dir),
                |dir| index_copy_path(dir),
            ];
            for file in files {
                let tmp = tempfile::tempdir().unwrap();
                let dir = tmp.path().join("store");
                create_empty_store(&dir, PW, FAST_KDF).unwrap();
                let path = file(&dir);
                let bytes = std::fs::read(&path).unwrap();
                std::fs::remove_file(&path).unwrap();
                put(&path);
                let kind_of = |path: &Path| std::fs::symlink_metadata(path).unwrap().file_type();
                let kind = kind_of(&path);

                open_store(&dir, PW).unwrap();
                assert!(kind_of(&path).is_file());
                assert_eq!(std::fs::read(&path).unwrap(), bytes);
                let mark = format!("{}.corrupt.", path.file_name().unwrap().to_str().unwrap());
                let aside: Vec<PathBuf> = std::fs::read_dir(path.parent().unwrap())
                    .unwrap()
                    .map(|entry| entry.unwrap().path())
                    .filter(|path| {
                        path.file_name()
                            .unwrap()
                            .to_str()
                            .unwrap()
                            .starts_with(&mark)
                    })
                    .collect();
                assert_eq!(aside.len(), 1);
                assert_eq!(kind_of(&aside[0]), kind);
                if kind.is_dir() {
                    assert_eq!(std::fs::read(aside[0].join("mine.txt")).unwrap(), b"mine");
                }
            }
        }
    }

    /// A read that finds nothing to unlock with leaves every place as it is.
    #[test]
    fn a_store_whose_header_places_hold_folders_is_left_as_it_is() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("store");
        create_empty_store(&dir, PW, FAST_KDF).unwrap();
        for file in [VaultHeader::path, VaultHeader::copy_path] {
            std::fs::remove_file(file(&dir)).unwrap();
            std::fs::create_dir(file(&dir)).unwrap();
        }
        assert!(matches!(
            open_store(&dir, PW),
            Err(UprivError::VaultHeaderUnreadable)
        ));
        for file in [VaultHeader::path, VaultHeader::copy_path] {
            assert!(file(&dir).is_dir());
        }
    }

    /// A derive that cannot run fails the unlock as itself; only settings that
    /// derive nothing let the unlock try the other blocks.
    #[test]
    fn a_derive_that_cannot_run_fails_the_unlock_and_never_reads_as_a_wrong_password() {
        let no_threads = UprivError::Io(std::io::Error::other("the threads did not start"));
        assert!(matches!(block_kek(Err(no_threads)), Err(UprivError::Io(_))));
        let short = UprivError::InsufficientRam {
            needed: 2,
            available: Some(1),
        };
        assert!(matches!(
            block_kek(Err(short)),
            Err(UprivError::InsufficientRam {
                needed: 2,
                available: Some(1)
            })
        ));
        let out_of_bounds = UprivError::VaultStoreInvalid {
            path: "header/vault.header".into(),
            detail: "KDF parameters out of bounds".into(),
        };
        assert!(matches!(block_kek(Err(out_of_bounds)), Ok(None)));
        assert!(matches!(
            block_kek(Err(UprivError::WrongPassword)),
            Ok(None)
        ));
        assert!(matches!(block_kek(Ok(Kek::new([1u8; 32]))), Ok(Some(_))));
    }

    #[test]
    fn a_failed_unlock_reads_four_blobs_at_most() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("vault").join(crate::paths::STORE_DIR_NAME);
        create_empty_store(&dir, PW, FAST_KDF).unwrap();
        let mut opened = open_store(&dir, PW).unwrap();
        for at in 0..10 {
            let path = format!("{at}.txt");
            write_logical_file(&dir, &opened.keys, &mut opened.index, &path, b"body").unwrap();
        }
        flush_index(&dir, &mut opened).unwrap();
        assert_eq!(sample(&dir).len(), SAMPLED_BLOBS);
        assert!(matches!(
            unlock(&dir, b"wrong", PreviousCopies::Keep),
            Err(UprivError::WrongPassword)
        ));
    }

    /// The identity comes from a header file that parses, else from the
    /// first blob whose key copy reads, and is absent with neither.
    #[test]
    fn the_identity_reads_from_a_header_else_from_a_key_copy() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("vault").join(crate::paths::STORE_DIR_NAME);
        create_empty_store(&dir, PW, FAST_KDF).unwrap();
        let mut opened = open_store(&dir, PW).unwrap();
        write_logical_file(&dir, &opened.keys, &mut opened.index, "a.txt", b"body").unwrap();
        flush_index(&dir, &mut opened).unwrap();
        let identity = opened.header.content_identity;
        assert_eq!(vault_identity(&dir), Some(identity));

        crate::host_fs::remove_file(VaultHeader::path(&dir)).unwrap();
        crate::host_fs::write(VaultHeader::copy_path(&dir), b"torn").unwrap();
        assert_eq!(vault_identity(&dir), Some(identity));

        let (blob, _) = crate::store::record::list_blobs(&dir).unwrap().remove(0);
        let mut bytes = crate::host_fs::read(&blob).unwrap();
        bytes[4..8].copy_from_slice(&2u32.to_le_bytes());
        crate::host_fs::write(&blob, &bytes).unwrap();
        assert_eq!(vault_identity(&dir), None);
    }

    /// A header and an index that open together repair the other files:
    /// before that, nothing is written.
    #[test]
    fn the_other_files_are_written_only_from_a_header_and_index_that_opened() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("vault").join(crate::paths::STORE_DIR_NAME);
        create_empty_store(&dir, PW, FAST_KDF).unwrap();
        let header_copy = VaultHeader::copy_path(&dir);
        let original = crate::host_fs::read(&header_copy).unwrap();
        crate::host_fs::write(&header_copy, b"torn").unwrap();
        // A wrong password writes nothing.
        assert!(unlock(&dir, b"wrong", PreviousCopies::Keep).is_err());
        assert_eq!(crate::host_fs::read(&header_copy).unwrap(), b"torn");
        let Ok(Unlock::Steady(unlocked)) = unlock(&dir, PW, PreviousCopies::Keep) else {
            panic!("a steady store");
        };
        assert!(unlocked.repaired);
        assert_eq!(crate::host_fs::read(&header_copy).unwrap(), original);
    }

    /// In a mode that overwrites, the twin an unlock writes again replaces
    /// the old file erased whole.
    #[cfg(unix)]
    #[test]
    fn a_twin_written_again_replaces_the_old_file_erased() {
        crate::vault::wipe::overwrite_with_zeros();
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("vault").join(crate::paths::STORE_DIR_NAME);
        create_empty_store(&dir, PW, FAST_KDF).unwrap();
        let header_copy = VaultHeader::copy_path(&dir);
        crate::host_fs::write(&header_copy, b"an older header").unwrap();
        let seen = crate::test_support::keep_file(&header_copy);
        let Ok(Unlock::Steady(unlocked)) = unlock(&dir, PW, PreviousCopies::Erase) else {
            panic!("a steady store");
        };
        assert!(unlocked.repaired);
        assert_eq!(seen.read(), [0; 15]);
    }

    #[cfg(unix)]
    #[test]
    fn unreadable_primary_header_falls_back_to_copy_without_overwriting_it() {
        use std::os::unix::fs::PermissionsExt;
        if unsafe { libc::geteuid() } == 0 {
            return;
        }
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("vault").join(crate::paths::STORE_DIR_NAME);
        create_empty_store(&dir, PW, FAST_KDF).unwrap();
        let primary = VaultHeader::path(&dir);
        let original = crate::host_fs::read(&primary).unwrap();
        std::fs::set_permissions(&primary, std::fs::Permissions::from_mode(0o000)).unwrap();

        let res = unlock(&dir, PW, PreviousCopies::Keep);
        std::fs::set_permissions(&primary, std::fs::Permissions::from_mode(0o600)).unwrap();

        let Ok(Unlock::Steady(unlocked)) = res else {
            panic!("expected steady unlock from header copy");
        };
        assert!(!unlocked.repaired);
        assert_eq!(crate::host_fs::read(&primary).unwrap(), original);
    }

    #[cfg(unix)]
    #[test]
    fn unreadable_primary_index_falls_back_to_copy_without_overwriting_newer_primary() {
        use std::os::unix::fs::PermissionsExt;
        if unsafe { libc::geteuid() } == 0 {
            return;
        }
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("vault").join(crate::paths::STORE_DIR_NAME);
        create_empty_store(&dir, PW, FAST_KDF).unwrap();
        let primary = super::super::index::index_path(&dir);
        let copy = super::super::index::index_copy_path(&dir);
        let older_copy = crate::host_fs::read(&copy).unwrap();

        let mut opened = open_store(&dir, PW).unwrap();
        write_logical_file(&dir, &opened.keys, &mut opened.index, "new.txt", b"fresh").unwrap();
        flush_index(&dir, &mut opened).unwrap();
        let newer_primary = crate::host_fs::read(&primary).unwrap();
        assert_ne!(newer_primary, older_copy);
        // Simulate an older copy beside a newer primary whose read hits EACCES.
        crate::host_fs::write(&copy, &older_copy).unwrap();
        std::fs::set_permissions(&primary, std::fs::Permissions::from_mode(0o000)).unwrap();

        let res = unlock(&dir, PW, PreviousCopies::Keep);
        std::fs::set_permissions(&primary, std::fs::Permissions::from_mode(0o600)).unwrap();

        let Ok(Unlock::Steady(unlocked)) = res else {
            panic!("expected steady unlock from index copy");
        };
        assert!(!unlocked.repaired);
        assert_eq!(crate::host_fs::read(&primary).unwrap(), newer_primary);

        // When the copy is also missing, an EACCES on the primary surfaces as an I/O error
        // rather than treating the index as lost.
        crate::host_fs::remove_file(&copy).unwrap();
        std::fs::set_permissions(&primary, std::fs::Permissions::from_mode(0o000)).unwrap();
        let err = unlock(&dir, PW, PreviousCopies::Keep);
        std::fs::set_permissions(&primary, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert!(matches!(err, Err(UprivError::Io(_))));
    }
}
