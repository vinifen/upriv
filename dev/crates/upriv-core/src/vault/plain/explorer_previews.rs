//! Explorer's previews of a plain-text folder's files and folders.
//!
//! Explorer keeps them in `thumbcache_*.db`, one file per size, and an entry
//! stays there after its file is gone, a file of a network folder too. It
//! names no path: its number is made from the drive, the file's own number,
//! its extension, and its write time, or, for a folder of a FAT or exFAT
//! drive, from the drive's name and the folder's path. So the numbers are
//! noted while the folder is there, with no file opened for it, and after the
//! close the bytes of each entry that has one of them are overwritten in
//! place. The entry itself stays: nothing asks for it again, and Explorer goes
//! on using the file.
//!
//! A folder's write time changes with each thing made in it, and NTFS brings
//! it to the listing Explorer reads only once somebody opens the folder. So a
//! folder's preview may carry any earlier one: the time the folder was made,
//! or the time something in it was made, which NTFS gives to both.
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
    /// The one [`Self::note_folders`] found. `None` when it did not answer.
    drive: Option<Drive>,
    numbers: std::collections::HashSet<u64>,
    /// Numbers of folders, still without their suffix ([`folder_numbers`]).
    folders: std::collections::HashSet<u64>,
}

/// What Explorer tells a drive by.
#[cfg(any(windows, test))]
struct Drive {
    /// As Windows keeps it in memory. A network folder has none.
    guid: Option<[u8; 16]>,
    serial: u32,
    label: Vec<u16>,
}

/// The numbers a folder's preview may have: Windows 10 adds nothing, Windows
/// 11 a small constant, and any other below this one is taken too.
#[cfg(any(windows, test))]
const FOLDER_SUFFIXES: u32 = 16;

/// Every step of Explorer's number, over the bytes of `data`.
#[cfg(any(windows, test))]
fn mix(number: u64, data: impl IntoIterator<Item = u8>) -> u64 {
    data.into_iter().fold(number, |number, byte| {
        number
            .wrapping_mul(0x820)
            .wrapping_add(u64::from(byte))
            .wrapping_add(number >> 2)
            ^ number
    })
}

#[cfg(any(windows, test))]
fn utf16_bytes(units: impl IntoIterator<Item = u16>) -> impl Iterator<Item = u8> {
    units.into_iter().flat_map(u16::to_le_bytes)
}

#[cfg(any(windows, test))]
impl Drive {
    /// Where a file's number may start. The path the person opened the folder
    /// by decides it: the drive's GUID; the serial number and the label, on a
    /// letter that leads to a network folder; or nothing of the drive, on a
    /// network path. A letter `subst` made takes either of the last two.
    fn starts(&self) -> impl Iterator<Item = u64> {
        const START: u64 = 0x95E7_29BA_2C37_FD21;
        let by_serial = mix(START, self.serial.to_le_bytes());
        let by_label = mix(by_serial, utf16_bytes(self.label.iter().copied()));
        let by_guid = self.guid.map(|guid| mix(START, guid));
        by_guid.into_iter().chain([by_label, START])
    }

    /// The number of a folder of a FAT or exFAT drive, which Explorer makes
    /// from its path there, in upper case and with no `\` in front.
    fn folder_path_number(&self, path: &[u16]) -> u64 {
        /// Where a write time would go.
        const NO_TIME: [u8; 8] = [0; 8];
        let serial = format!("?{:x}?", self.serial);
        let drive = self.label.iter().copied().chain(serial.encode_utf16());
        crc64(utf16_bytes(drive.chain(path.iter().copied())).chain(NO_TIME))
    }
}

/// The CRC Explorer uses: reflected, from all ones, with nothing at the end.
#[cfg(any(windows, test))]
fn crc64(data: impl Iterator<Item = u8>) -> u64 {
    const POLYNOMIAL: u64 = 0x92C6_4265_D321_39A4;
    data.fold(u64::MAX, |crc, byte| {
        (0..8).fold(crc ^ u64::from(byte), |crc, _| {
            crc >> 1 ^ (POLYNOMIAL * (crc & 1))
        })
    })
}

/// The number of the preview of a file: where it starts ([`Drive::starts`]),
/// its number on the drive, the extension of its name, and its write time
/// (100 ns ticks since 1601). A folder's starts the same way
/// ([`folder_numbers`]).
#[cfg(any(windows, test))]
fn preview_number(start: u64, index: u64, name: &str, written: u64) -> u64 {
    const TICKS_PER_SECOND: u64 = 10_000_000;
    let number = mix(start, index.to_le_bytes());
    let number = mix(number, utf16_bytes(extension(name).encode_utf16()));
    // The time in the two-second steps of DOS, rounded up, then what the
    // rounding added, when it added something.
    let seconds = written.div_ceil(2 * TICKS_PER_SECOND) * 2;
    let number = mix(number, dos_time(seconds).to_le_bytes());
    match seconds * TICKS_PER_SECOND - written {
        0 => number,
        added => mix(number, (added as u32).to_le_bytes()),
    }
}

#[cfg(any(windows, test))]
fn folder_numbers(number: u64) -> impl Iterator<Item = u64> {
    std::iter::once(number)
        .chain((0..FOLDER_SUFFIXES).map(move |suffix| mix(number, suffix.to_le_bytes())))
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
    pub(super) fn note_file(&mut self, rel: &str, stamp: &super::disk::DiskStamp) {
        const TICKS_TO_UNIX_EPOCH: i128 = 116_444_736_000_000_000;
        let name = rel.rsplit('/').next().unwrap_or(rel);
        let written = u64::try_from(stamp.modified / 100 + TICKS_TO_UNIX_EPOCH);
        if let (Some((_, index)), Ok(written)) = (stamp.inode, written) {
            let numbers = self.numbers_of(name, index, written);
            self.numbers.extend(numbers);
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
        self.folders.extend(seen.folders);
    }

    /// `folder`, every folder in it, and the one that holds it: Explorer draws
    /// a folder with the pictures inside. Comes before the files, since it
    /// finds the drive they are on.
    pub(super) fn note_folders(&mut self, folder: &Path) {
        self.drive = Drive::of(folder);
        if self.drive.is_none() {
            return;
        }
        let mut left = super::disk::MAX_SCAN_ENTRIES;
        if let Some(parent) = folder.parent() {
            self.note_folder(parent, &mut left);
        }
        let mut pending = vec![folder.to_path_buf()];
        while let Some(dir) = pending.pop() {
            pending.extend(self.note_folder(&dir, &mut left));
        }
    }

    /// Answers the folders in it. `left` is how many entries may still be read.
    fn note_folder(&mut self, folder: &Path, left: &mut usize) -> Vec<std::path::PathBuf> {
        use crate::host_fs::{windows_file_info, windows_open_attributes};
        use std::os::windows::fs::MetadataExt;
        let (mut inside, mut times) = (Vec::new(), Vec::new());
        for entry in std::fs::read_dir(folder).into_iter().flatten().flatten() {
            if *left == 0 {
                break;
            }
            *left -= 1;
            // The listing holds this, so nothing is opened for it.
            let Ok(listed) = entry.metadata() else {
                continue;
            };
            times.push(listed.creation_time());
            // A link or junction is not a folder here.
            if listed.is_dir() {
                inside.push(entry.path());
            }
        }
        let (Ok(dir), Some(name)) = (windows_open_attributes(folder), folder.file_name()) else {
            return inside;
        };
        if let Ok(info) = windows_file_info(&dir) {
            times.extend([info.created, info.last_write].map(|time| time as u64));
            let name = name.to_string_lossy();
            for written in times {
                let numbers = self.numbers_of(&name, info.index, written);
                self.folders.extend(numbers);
            }
        }
        if let (Some(drive), Some(path)) = (&self.drive, path_on_drive(&dir)) {
            self.numbers
                .insert(drive.folder_path_number(&upper_case(&path)));
        }
        inside
    }

    /// One for each way the person may have opened the folder.
    fn numbers_of(&self, name: &str, index: u64, written: u64) -> Vec<u64> {
        let starts = self.drive.iter().flat_map(Drive::starts);
        starts
            .map(|start| preview_number(start, index, name, written))
            .collect()
    }

    /// Overwrite the previews noted here.
    pub(super) fn overwrite(mut self) {
        use std::os::windows::fs::OpenOptionsExt;
        const SHARE_ALL: u32 = 0x1 | 0x2 | 0x4;
        const OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        self.numbers
            .extend(self.folders.iter().copied().flat_map(folder_numbers));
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

#[cfg(windows)]
impl Drive {
    /// The one `folder` is on.
    fn of(folder: &Path) -> Option<Self> {
        use std::os::windows::io::AsRawHandle;
        /// The longest the call answers, with its NUL (`MAX_PATH + 1`).
        const LABEL_ROOM: usize = 261;
        #[link(name = "kernel32")]
        extern "system" {
            fn GetVolumeInformationByHandleW(
                file: *mut core::ffi::c_void,
                label: *mut u16,
                label_size: u32,
                serial: *mut u32,
                max_component: *mut u32,
                flags: *mut u32,
                fs_name: *mut u16,
                fs_name_size: u32,
            ) -> i32;
        }
        let dir = crate::host_fs::windows_open_attributes(folder).ok()?;
        let (mut label, mut serial) = ([0u16; LABEL_ROOM], 0u32);
        let answered = unsafe {
            GetVolumeInformationByHandleW(
                dir.as_raw_handle(),
                label.as_mut_ptr(),
                label.len() as u32,
                &mut serial,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                0,
            )
        } != 0;
        let end = label.iter().position(|unit| *unit == 0)?;
        answered.then(|| Self {
            guid: volume_guid(folder),
            serial,
            label: label[..end].to_vec(),
        })
    }
}

/// Where an open folder is on its drive, with no `\` in front.
#[cfg(windows)]
fn path_on_drive(dir: &std::fs::File) -> Option<Vec<u16>> {
    use std::os::windows::io::AsRawHandle;
    const VOLUME_NAME_NONE: u32 = 0x4;
    #[link(name = "kernel32")]
    extern "system" {
        fn GetFinalPathNameByHandleW(
            file: *mut core::ffi::c_void,
            path: *mut u16,
            path_size: u32,
            flags: u32,
        ) -> u32;
    }
    let mut path = vec![0u16; 512];
    loop {
        let room = path.len();
        let len = unsafe {
            GetFinalPathNameByHandleW(
                dir.as_raw_handle(),
                path.as_mut_ptr(),
                room as u32,
                VOLUME_NAME_NONE,
            )
        } as usize;
        match len {
            0 => return None,
            // It did not fit, and this is the room it needs.
            len if len >= room => path.resize(len + 1, 0),
            len => {
                path.truncate(len);
                let front = usize::from(path[0] == u16::from(b'\\'));
                return Some(path.split_off(front));
            }
        }
    }
}

/// The way Explorer does it, the same in every language of Windows.
#[cfg(windows)]
fn upper_case(text: &[u16]) -> Vec<u16> {
    const LCMAP_UPPERCASE: u32 = 0x200;
    #[link(name = "kernel32")]
    extern "system" {
        fn LCMapStringEx(
            locale: *const u16,
            flags: u32,
            text: *const u16,
            text_len: i32,
            mapped: *mut u16,
            mapped_len: i32,
            version: *const core::ffi::c_void,
            reserved: *const core::ffi::c_void,
            sort: isize,
        ) -> i32;
    }
    // An empty name is the invariant locale, which changes no length.
    let invariant = [0u16];
    let mut mapped = vec![0u16; text.len()];
    unsafe {
        LCMapStringEx(
            invariant.as_ptr(),
            LCMAP_UPPERCASE,
            text.as_ptr(),
            text.len() as i32,
            mapped.as_mut_ptr(),
            mapped.len() as i32,
            std::ptr::null(),
            std::ptr::null(),
            0,
        )
    };
    mapped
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
pub(super) struct ExplorerPreviews {}

#[cfg(not(windows))]
impl ExplorerPreviews {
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

    fn drive(guid: Option<&str>, serial: u32, label: &str) -> Drive {
        Drive {
            guid: guid.map(|guid| uuid::Uuid::parse_str(guid).unwrap().to_bytes_le()),
            serial,
            label: label.encode_utf16().collect(),
        }
    }

    /// Every number of a file, and of a folder.
    fn file_numbers(drive: &Drive, index: u64, name: &str, written: u64) -> Vec<u64> {
        let number = |start| preview_number(start, index, name, written);
        drive.starts().map(number).collect()
    }

    fn folder_numbers_of(drive: &Drive, index: u64, name: &str, written: u64) -> Vec<u64> {
        let numbers = file_numbers(drive, index, name, written);
        numbers.into_iter().flat_map(folder_numbers).collect()
    }

    fn by_path(label: &str, serial: u32, path: &str) -> u64 {
        drive(None, serial, label).folder_path_number(&path.encode_utf16().collect::<Vec<_>>())
    }

    // The expected numbers, written as the bytes Windows answers, are what
    // `IThumbnailCache` gave on each system.

    #[test]
    fn the_numbers_are_the_ones_windows_10_and_11_give() {
        let eleven = drive(
            Some("f0afa6f3-27cc-42e6-8df8-6c99694dae90"),
            0x1226_9F66,
            "Windows",
        );
        let photo = file_numbers(
            &eleven,
            0x0004_0000_0000_017F,
            "L1.jpg",
            134_430_229_838_299_628,
        );
        assert!(photo.contains(&0xD3D3_C536_EDF3_32D7u64.swap_bytes()));
        // A write time on a two-second step, whatever the name but its end.
        let exact = file_numbers(
            &eleven,
            0x0005_0000_0000_0721,
            "EXACT.jpg",
            134_225_248_900_000_000,
        );
        assert!(exact.contains(&0x01E5_AB8C_202F_7948u64.swap_bytes()));
        let folder = folder_numbers_of(
            &eleven,
            0x0003_0000_0000_0918,
            "plain",
            134_430_236_991_993_892,
        );
        assert!(folder.contains(&0x4022_3513_4C6F_3097u64.swap_bytes()));

        let ten = drive(Some("c775a0c2-81ce-417a-b081-ca835d5d9872"), 0, "");
        let photo = file_numbers(
            &ten,
            0x0002_0000_0001_9CAC,
            "B1.jpg",
            134_430_238_871_119_387,
        );
        assert!(photo.contains(&0xA774_05FE_7E30_AE0Cu64.swap_bytes()));
        let folder = folder_numbers_of(
            &ten,
            0x0002_0000_0001_9CAE,
            "on.ly",
            134_430_238_941_275_558,
        );
        assert!(folder.contains(&0x7819_F1D6_B7E3_3C95u64.swap_bytes()));
    }

    #[test]
    fn a_network_folder_is_known_by_its_letter_and_by_its_network_path() {
        let share = drive(None, 0x1226_9F66, "Windows");
        let written = 132_331_470_100_000_000;
        let photo = file_numbers(&share, 0x0003_0000_0000_0516, "b.png", written);
        let folder = folder_numbers_of(&share, 0x0006_0000_0000_0514, "F", written);
        // `Z:\d`, then `\\localhost\t\d`.
        for number in [0x12EE_CA7A_132B_20C2u64, 0x6773_531B_B8B3_DFAB] {
            assert!(photo.contains(&number.swap_bytes()), "{number:x}");
        }
        for number in [0x118A_F6C7_8995_EE64u64, 0x4809_5BB6_7AD1_EF02] {
            assert!(folder.contains(&number.swap_bytes()), "{number:x}");
        }
    }

    #[test]
    fn a_folder_of_a_fat_or_exfat_drive_is_known_by_its_path() {
        for (label, serial, path, number) in [
            (
                "TEST",
                0xEC00_D136,
                "FORM\\UM.DOIS",
                0x89AC_ED85_FE6D_D4B1u64,
            ),
            ("TEST", 0x1, "E\\F", 0x6527_6B71_6408_A0C1),
            ("", 0x1234_5678, "E\\F", 0xD330_A314_B7D7_6009),
            // A label keeps its case.
            ("a$1", 0xF07C_BF1F, "CASOS\\É ÇÃO", 0xDD09_9B26_E50D_BEDB),
        ] {
            assert_eq!(by_path(label, serial, path), number.swap_bytes(), "{path}");
        }
        // Its files are known as anywhere else.
        let exfat = drive(
            Some("1087fd6f-0000-0000-0000-010000000000"),
            0xEC00_D136,
            "TEST",
        );
        let photo = file_numbers(&exfat, 0x14_0000, "p.png", 134_433_190_480_000_000);
        assert!(photo.contains(&0xA3B9_DC91_2099_4FC0u64.swap_bytes()));
    }

    #[cfg(windows)]
    #[test]
    fn a_folder_is_noted_by_every_write_time_it_had() {
        use crate::host_fs::{windows_file_info, windows_open_attributes};
        let info_of = |path: &Path| windows_file_info(&windows_open_attributes(path).unwrap());
        let temp = tempfile::tempdir().unwrap();
        let folder = temp.path().join("Férias");
        let photo = folder.join("a.png");
        let mut written = Vec::new();
        let steps: [&dyn Fn() -> std::io::Result<()>; 3] = [
            &|| std::fs::create_dir(&folder),
            &|| std::fs::create_dir(folder.join("Praia")),
            &|| std::fs::write(&photo, b"a"),
        ];
        for step in steps {
            std::thread::sleep(std::time::Duration::from_millis(20));
            step().unwrap();
            written.push(info_of(&folder).unwrap().last_write as u64);
        }

        let mut previews = ExplorerPreviews::default();
        previews.note_folders(&folder);
        let index = info_of(&folder).unwrap().index;
        for written in written {
            let numbers = previews.numbers_of("Férias", index, written);
            assert!(!numbers.is_empty());
            assert!(numbers.iter().all(|n| previews.folders.contains(n)));
        }
        // By path too: the folder, the one in it, and the one that holds it.
        assert_eq!(previews.numbers.len(), 3);
        let stamp = super::super::disk::stamp_of_info(&info_of(&photo).unwrap());
        previews.note_file("a.png", &stamp);
        let of_file = previews.drive.as_ref().unwrap().starts().count();
        assert_eq!(previews.numbers.len(), 3 + of_file);

        let text = |units: &[u16]| String::from_utf16(units).unwrap();
        let path = path_on_drive(&windows_open_attributes(&folder).unwrap()).unwrap();
        assert!(text(&path).ends_with("\\Férias") && !text(&path).starts_with('\\'));
        assert!(text(&upper_case(&path)).ends_with("\\FÉRIAS"));
        assert_eq!(text(&upper_case(&[0x00DF, 0x0131])), "ßı");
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
