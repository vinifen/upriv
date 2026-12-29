//! Explorer's previews of a plain-text folder's files and folders.
//!
//! Explorer keeps them in `thumbcache_*.db`, one file per size, and an entry
//! stays there after its file is gone. It names no path: its number is made
//! from the drive, the file's own number, its extension, and its write time.
//! So the numbers are noted while the folder is there, with no file opened
//! for it, and after the close the bytes of each entry that has one of them
//! are overwritten in place. The entry itself stays: nothing asks for it
//! again, and Explorer goes on using the file.
//!
//! The files Upriv writes there carry a mark that keeps Explorer from drawing
//! them (`residue::exclude_file`). This is for the ones other apps save, for
//! the folders, and for a drive that cannot hold the mark.

#[cfg(windows)]
use std::path::Path;

/// The numbers Explorer would give the previews seen so far.
#[cfg(windows)]
#[derive(Default)]
pub(super) struct ExplorerPreviews {
    /// The drive's GUID, as Windows keeps it in memory. `None` on a network
    /// folder, which has none.
    volume: Option<[u8; 16]>,
    numbers: std::collections::HashSet<u64>,
}

/// The numbers a folder's preview may have: Windows 10 adds nothing, Windows
/// 11 a small constant, and any other below this one is taken too.
#[cfg(any(windows, test))]
const FOLDER_SUFFIXES: u32 = 16;

/// Every step of Explorer's number, over the bytes of `data`.
#[cfg(any(windows, test))]
fn mix(number: u64, data: &[u8]) -> u64 {
    data.iter().fold(number, |number, byte| {
        number
            .wrapping_mul(0x820)
            .wrapping_add(u64::from(*byte))
            .wrapping_add(number >> 2)
            ^ number
    })
}

/// The number of the preview of a file: its drive, its number there, the
/// extension of its name, and its write time (100 ns ticks since 1601). A
/// folder's starts the same way ([`folder_numbers`]).
#[cfg(any(windows, test))]
fn preview_number(volume: &[u8; 16], index: u64, name: &str, written: u64) -> u64 {
    const START: u64 = 0x95E7_29BA_2C37_FD21;
    const TICKS_PER_SECOND: u64 = 10_000_000;
    let number = mix(mix(START, volume), &index.to_le_bytes());
    let number = extension(name)
        .encode_utf16()
        .fold(number, |number, unit| mix(number, &unit.to_le_bytes()));
    // The time in the two-second steps of DOS, rounded up, then what the
    // rounding added, when it added something.
    let seconds = written.div_ceil(2 * TICKS_PER_SECOND) * 2;
    let number = mix(number, &dos_time(seconds).to_le_bytes());
    match seconds * TICKS_PER_SECOND - written {
        0 => number,
        added => mix(number, &(added as u32).to_le_bytes()),
    }
}

#[cfg(any(windows, test))]
fn folder_numbers(number: u64) -> impl Iterator<Item = u64> {
    std::iter::once(number)
        .chain((0..FOLDER_SUFFIXES).map(move |suffix| mix(number, &suffix.to_le_bytes())))
}

/// With its dot, the way the Shell finds it: a space after the last dot means
/// there is none.
#[cfg(any(windows, test))]
fn extension(name: &str) -> &str {
    match name.rfind(['.', ' ']) {
        Some(at) if name[at..].starts_with('.') => &name[at..],
        _ => "",
    }
}

/// The DOS date and time of a second since 1601, the date in the high half.
#[cfg(any(windows, test))]
fn dos_time(seconds: u64) -> u32 {
    let (days, second) = ((seconds / 86_400) as i64, (seconds % 86_400) as u32);
    // Days since 1 March of year 0, to a calendar date with years that start
    // in March.
    let days = days + 584_694;
    let era = days / 146_097;
    let day_of_era = days % 146_097;
    let year_of_era =
        (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let shifted = (5 * day_of_year + 2) / 153;
    let day = (day_of_year - (153 * shifted + 2) / 5 + 1) as u32;
    let month = if shifted < 10 {
        shifted + 3
    } else {
        shifted - 9
    } as u32;
    let year = year_of_era + era * 400 + i64::from(month <= 2);
    let year = (year - 1980).clamp(0, 127) as u32;
    let time = (second / 3_600) << 11 | (second / 60 % 60) << 5 | (second % 60 / 2);
    (year << 9 | month << 5 | day) << 16 | time
}

/// Overwrite in one cache file the picture of each entry whose number is in
/// `numbers`. Returns how many. Explorer may write to the file meanwhile, so
/// an entry is read again right before its bytes go, and the walk ends at the
/// first thing that is not an entry.
#[cfg(any(windows, test))]
fn overwrite_entries<F>(
    file: &mut F,
    numbers: &std::collections::HashSet<u64>,
) -> std::io::Result<u32>
where
    F: std::io::Read + std::io::Write + std::io::Seek,
{
    use std::io::SeekFrom;
    /// What Windows 10 and 11 write.
    const VERSION: u32 = 32;
    const FILE_HEADER: u64 = 24;
    const ENTRY_HEADER: usize = 56;
    const MAGIC: &[u8; 4] = b"CMMM";
    let end = file.seek(SeekFrom::End(0))?;
    file.seek(SeekFrom::Start(0))?;
    let mut start = [0u8; FILE_HEADER as usize];
    if end < FILE_HEADER {
        return Ok(0);
    }
    file.read_exact(&mut start)?;
    let u32_at = |bytes: &[u8], at: usize| {
        u32::from_le_bytes([bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]])
    };
    if &start[..4] != MAGIC || u32_at(&start, 4) != VERSION {
        return Ok(0);
    }
    let mut overwritten = 0;
    let mut at = FILE_HEADER;
    while at + ENTRY_HEADER as u64 <= end {
        let mut entry = [0u8; ENTRY_HEADER];
        file.seek(SeekFrom::Start(at))?;
        file.read_exact(&mut entry)?;
        let size = u64::from(u32_at(&entry, 4));
        if &entry[..4] != MAGIC || size < ENTRY_HEADER as u64 || at + size > end {
            break;
        }
        let number = u64::from(u32_at(&entry, 8)) | u64::from(u32_at(&entry, 12)) << 32;
        // The entry's name in the cache and a gap sit before the picture.
        let before =
            ENTRY_HEADER as u64 + u64::from(u32_at(&entry, 16)) + u64::from(u32_at(&entry, 20));
        let picture = u64::from(u32_at(&entry, 24));
        if picture > 0 && before + picture <= size && numbers.contains(&number) {
            let mut noise = vec![0u8; picture as usize];
            rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, &mut noise);
            file.seek(SeekFrom::Start(at + before))?;
            file.write_all(&noise)?;
            overwritten += 1;
        }
        at += size;
    }
    Ok(overwritten)
}

#[cfg(windows)]
impl ExplorerPreviews {
    /// For the files of `folder`, on its drive.
    pub(super) fn of(folder: &Path) -> Self {
        Self {
            volume: volume_guid(folder),
            numbers: Default::default(),
        }
    }

    pub(super) fn note_file(&mut self, rel: &str, stamp: &super::disk::DiskStamp) {
        let name = rel.rsplit('/').next().unwrap_or(rel);
        if let Some(number) = self.number(name, stamp) {
            self.numbers.insert(number);
        }
    }

    pub(super) fn note_scan(&mut self, scan: &super::disk::Scan) {
        for (rel, seen) in &scan.entries {
            if let super::disk::Seen::File(stamp) = seen {
                self.note_file(rel, stamp);
            }
        }
    }

    /// What another look at the same folder noted.
    pub(super) fn add(&mut self, seen: Self) {
        self.numbers.extend(seen.numbers);
    }

    /// `folder`, every folder in it, and the one that holds it: Explorer draws
    /// a folder with the pictures inside.
    pub(super) fn note_folders(&mut self, folder: &Path) {
        if self.volume.is_none() {
            return;
        }
        if let Some(parent) = folder.parent() {
            self.note_folder(parent);
        }
        let mut left = super::disk::MAX_SCAN_ENTRIES;
        let mut pending = vec![folder.to_path_buf()];
        while let Some(dir) = pending.pop() {
            self.note_folder(&dir);
            for entry in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
                // A link or junction is not a folder here.
                if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                    pending.push(entry.path());
                }
                left -= 1;
                if left == 0 {
                    return;
                }
            }
        }
    }

    fn note_folder(&mut self, folder: &Path) {
        use crate::host_fs::{windows_file_info, windows_open_attributes};
        let info = windows_open_attributes(folder).and_then(|dir| windows_file_info(&dir));
        let (Ok(info), Some(name)) = (info, folder.file_name()) else {
            return;
        };
        let stamp = super::disk::stamp_of_info(&info);
        if let Some(number) = self.number(&name.to_string_lossy(), &stamp) {
            self.numbers.extend(folder_numbers(number));
        }
    }

    fn number(&self, name: &str, stamp: &super::disk::DiskStamp) -> Option<u64> {
        const TICKS_TO_UNIX_EPOCH: i128 = 116_444_736_000_000_000;
        let (_, index) = stamp.inode?;
        let written = u64::try_from(stamp.modified / 100 + TICKS_TO_UNIX_EPOCH).ok()?;
        Some(preview_number(self.volume.as_ref()?, index, name, written))
    }

    /// Overwrite the previews noted here.
    pub(super) fn overwrite(self) {
        use std::os::windows::fs::OpenOptionsExt;
        const SHARE_ALL: u32 = 0x1 | 0x2 | 0x4;
        const OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        let Some(local) = std::env::var_os("LOCALAPPDATA").filter(|_| !self.numbers.is_empty())
        else {
            return;
        };
        let cache = Path::new(&local).join(r"Microsoft\Windows\Explorer");
        let (mut overwritten, mut failed) = (0u32, false);
        for entry in std::fs::read_dir(cache).into_iter().flatten().flatten() {
            let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
            if !name.starts_with("thumbcache_") || !name.ends_with(".db") {
                continue;
            }
            // Explorer holds them open and shares everything.
            let done = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .share_mode(SHARE_ALL)
                .custom_flags(OPEN_REPARSE_POINT)
                .open(entry.path())
                .and_then(|mut file| {
                    let count = overwrite_entries(&mut file, &self.numbers)?;
                    if count > 0 {
                        file.sync_all()?;
                    }
                    Ok(count)
                });
            match done {
                Ok(count) => overwritten += count,
                Err(_) => failed = true,
            }
        }
        if overwritten > 0 {
            crate::logging::log_event(
                crate::logging::LogLevel::Info,
                "vault_thumbnail_wiped",
                &[("count", overwritten.to_string().as_str())],
            );
        }
        if failed {
            crate::logging::log_event(
                crate::logging::LogLevel::Warn,
                "vault_thumbnail_purge_failed",
                &[],
            );
        }
    }
}

/// The GUID of the drive `folder` is on.
#[cfg(windows)]
fn volume_guid(folder: &Path) -> Option<[u8; 16]> {
    #[link(name = "kernel32")]
    extern "system" {
        fn GetVolumePathNameW(file: *const u16, volume: *mut u16, len: u32) -> i32;
        fn GetVolumeNameForVolumeMountPointW(root: *const u16, name: *mut u16, len: u32) -> i32;
    }
    let wide = crate::host_fs::windows_verbatim_wide(folder);
    let mut root = [0u16; 1024];
    let mut name = [0u16; 64];
    let found = unsafe {
        GetVolumePathNameW(wide.as_ptr(), root.as_mut_ptr(), root.len() as u32) != 0
            && GetVolumeNameForVolumeMountPointW(
                root.as_ptr(),
                name.as_mut_ptr(),
                name.len() as u32,
            ) != 0
    };
    if !found {
        return None;
    }
    let end = name.iter().position(|unit| *unit == 0)?;
    // `\\?\Volume{GUID}\`
    let name = String::from_utf16_lossy(&name[..end]);
    let guid = name.split_once('{')?.1.split_once('}')?.0;
    Some(uuid::Uuid::parse_str(guid).ok()?.to_bytes_le())
}

/// Only Windows has them: Linux finds its previews by the path they name
/// (`mount::thumbnails`).
#[cfg(not(windows))]
#[derive(Default)]
pub(super) struct ExplorerPreviews;

#[cfg(not(windows))]
impl ExplorerPreviews {
    pub(super) fn of(_folder: &std::path::Path) -> Self {
        Self
    }

    pub(super) fn note_file(&mut self, _rel: &str, _stamp: &super::disk::DiskStamp) {}

    pub(super) fn note_scan(&mut self, _scan: &super::disk::Scan) {}

    pub(super) fn note_folders(&mut self, _folder: &std::path::Path) {}

    pub(super) fn add(&mut self, _seen: Self) {}

    pub(super) fn overwrite(self) {}
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    fn volume(guid: &str) -> [u8; 16] {
        uuid::Uuid::parse_str(guid).unwrap().to_bytes_le()
    }

    fn number(bytes: [u8; 8]) -> u64 {
        u64::from_le_bytes(bytes)
    }

    /// The expected numbers are what `IThumbnailCache` answered on each system.
    #[test]
    fn the_numbers_are_the_ones_windows_10_and_11_give() {
        let eleven = volume("f0afa6f3-27cc-42e6-8df8-6c99694dae90");
        assert_eq!(
            preview_number(
                &eleven,
                0x0004_0000_0000_017f,
                "L1.jpg",
                134_430_229_838_299_628
            ),
            number([0xD3, 0xD3, 0xC5, 0x36, 0xED, 0xF3, 0x32, 0xD7])
        );
        // A write time on a two-second step, whatever the name but its end.
        assert_eq!(
            preview_number(
                &eleven,
                0x0005_0000_0000_0721,
                "EXACT.jpg",
                134_225_248_900_000_000
            ),
            number([0x01, 0xE5, 0xAB, 0x8C, 0x20, 0x2F, 0x79, 0x48])
        );
        let folder = preview_number(
            &eleven,
            0x0003_0000_0000_0918,
            "plain",
            134_430_236_991_993_892,
        );
        let expected = number([0x40, 0x22, 0x35, 0x13, 0x4C, 0x6F, 0x30, 0x97]);
        assert!(folder_numbers(folder).any(|number| number == expected));

        let ten = volume("c775a0c2-81ce-417a-b081-ca835d5d9872");
        assert_eq!(
            preview_number(
                &ten,
                0x0002_0000_0001_9cac,
                "B1.jpg",
                134_430_238_871_119_387
            ),
            number([0xA7, 0x74, 0x05, 0xFE, 0x7E, 0x30, 0xAE, 0x0C])
        );
        let folder = preview_number(
            &ten,
            0x0002_0000_0001_9cae,
            "on.ly",
            134_430_238_941_275_558,
        );
        let expected = number([0x78, 0x19, 0xF1, 0xD6, 0xB7, 0xE3, 0x3C, 0x95]);
        assert!(folder_numbers(folder).any(|number| number == expected));
    }

    #[test]
    fn dos_times_follow_the_calendar() {
        let dos = |date: (u32, u32, u32), time: (u32, u32, u32)| {
            ((date.0 - 1980) << 9 | date.1 << 5 | date.2) << 16
                | time.0 << 11
                | time.1 << 5
                | (time.2 / 2)
        };
        // Seconds from 1601 to 1970, then the Unix time.
        let at = |unix: u64| dos_time(11_644_473_600 + unix);
        assert_eq!(at(951_782_400), dos((2000, 2, 29), (0, 0, 0)));
        assert_eq!(at(1_798_761_598), dos((2026, 12, 31), (23, 59, 58)));
        assert_eq!(at(1_709_251_200), dos((2024, 3, 1), (0, 0, 0)));
    }

    #[test]
    fn an_extension_is_what_follows_the_last_dot_with_no_space_after_it() {
        assert_eq!(extension("photo.JPG"), ".JPG");
        assert_eq!(extension("a.b c.jpeg"), ".jpeg");
        assert_eq!(extension("a.b c"), "");
        assert_eq!(extension("folder"), "");
    }

    fn entry(number: u64, picture: &[u8]) -> Vec<u8> {
        let name = [0x61u8, 0, 0x62, 0];
        let mut entry = b"CMMM".to_vec();
        let size = 56 + name.len() + 2 + picture.len();
        entry.extend((size as u32).to_le_bytes());
        entry.extend(number.to_le_bytes());
        for value in [name.len() as u32, 2, picture.len() as u32, 96, 96, 0] {
            entry.extend(value.to_le_bytes());
        }
        entry.extend([0u8; 16]);
        entry.extend(name);
        entry.extend([0u8; 2]);
        entry.extend(picture);
        entry
    }

    #[test]
    fn only_the_pictures_of_the_noted_numbers_are_overwritten() {
        let mut cache = b"CMMM".to_vec();
        for value in [32u32, 3, 0, 24, 0] {
            cache.extend(value.to_le_bytes());
        }
        let mut pictures = Vec::new();
        for number in [7u64, 8, 9] {
            let picture = [number as u8; 64];
            cache.extend(entry(number, &picture));
            pictures.push(cache.len() - 64);
        }
        cache.extend([0u8; 100]);
        let numbers = HashSet::from([8, 9, 10]);

        let mut file = std::io::Cursor::new(cache.clone());
        assert_eq!(overwrite_entries(&mut file, &numbers).unwrap(), 2);
        let after = file.into_inner();
        assert_eq!(after.len(), cache.len());
        assert_eq!(after[..pictures[1]], cache[..pictures[1]]);
        assert_ne!(after[pictures[1]..][..64], [8u8; 64]);
        assert_ne!(after[pictures[2]..][..64], [9u8; 64]);
        assert_eq!(after[pictures[2] + 64..], [0u8; 100]);

        // Another layout is left as it is.
        cache[4] = 31;
        let mut file = std::io::Cursor::new(cache.clone());
        assert_eq!(overwrite_entries(&mut file, &numbers).unwrap(), 0);
        assert_eq!(file.into_inner(), cache);
    }
}
