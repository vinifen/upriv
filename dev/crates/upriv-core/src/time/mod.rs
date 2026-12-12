//! UTC time helpers for the whole crate (`std` only — no external time deps).
//!
//! User-facing date formatting lives in `@upriv/shared`; core uses UTC wire formats.

use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// ISO-8601 UTC with milliseconds, e.g. `2026-05-29T12:00:00.010Z`.
pub fn utc_timestamp_iso_millis() -> String {
    let duration = unix_now();
    let (y, mo, d, h, mi, s) = utc_ymdhms(duration.as_secs());
    format!(
        "{y:04}-{mo:02}-{d:02}T{h:02}:{mi:02}:{s:02}.{ms:03}Z",
        ms = duration.subsec_millis()
    )
}

/// Unix epoch milliseconds — compact timestamp for encrypted structures.
///
/// The sealed index uses this instead of the ISO string in `persistence.json`:
/// it is never read by a human and converts to `SystemTime` for mount `stat`.
pub fn unix_millis() -> u64 {
    unix_now().as_millis() as u64
}

/// Filename stamp `YYYYMMDDHHmmss` (UTC).
pub fn utc_filename_stamp() -> String {
    filename_stamp_at(unix_now().as_secs())
}

/// Filename stamp `YYYYMMDDHHmmss` (UTC) of the Unix second `seconds`.
pub fn filename_stamp_at(seconds: u64) -> String {
    let (y, mo, d, h, mi, s) = utc_ymdhms(seconds);
    format!("{y:04}{mo:02}{d:02}{h:02}{mi:02}{s:02}")
}

/// `YYYYMMDDHHmmss` → `YYYY-MM-DDTHH:MM:SSZ`. `None` when `stamp` is not 14 digits.
pub fn filename_stamp_to_iso(stamp: &str) -> Option<String> {
    if stamp.len() != 14 || !stamp.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    Some(format!(
        "{}-{}-{}T{}:{}:{}Z",
        &stamp[0..4],
        &stamp[4..6],
        &stamp[6..8],
        &stamp[8..10],
        &stamp[10..12],
        &stamp[12..14],
    ))
}

/// `YYYYMMDDHHmmss` → `YYYY-MM-DDTHH:MM:SS.000Z`, the form of every time
/// inside a file Upriv writes. `None` when `stamp` is not 14 digits.
pub fn filename_stamp_to_iso_millis(stamp: &str) -> Option<String> {
    filename_stamp_to_iso(stamp).map(|iso| format!("{}.000Z", &iso[..iso.len() - 1]))
}

/// `YYYY-MM-DDTHH:MM:SS.mmmZ`, the form of every time inside a file Upriv
/// writes → the filename stamp of its second. `None` for any other text, or a
/// time that is no real UTC instant from 1970 on.
pub fn iso_millis_to_filename_stamp(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let shape = bytes.len() == 24
        && bytes.iter().enumerate().all(|(at, byte)| match at {
            4 | 7 => *byte == b'-',
            10 => *byte == b'T',
            13 | 16 => *byte == b':',
            19 => *byte == b'.',
            23 => *byte == b'Z',
            _ => byte.is_ascii_digit(),
        });
    if !shape {
        return None;
    }
    let stamp: String = [
        &text[0..4],
        &text[5..7],
        &text[8..10],
        &text[11..13],
        &text[14..16],
        &text[17..19],
    ]
    .concat();
    filename_stamp_to_time(&stamp).map(|_| stamp)
}

/// Filename stamp `YYYYMMDDHHmmss` (UTC) → the instant it names. `None` when
/// `stamp` is not 14 digits of a real UTC date and time from 1970 on.
pub fn filename_stamp_to_time(stamp: &str) -> Option<SystemTime> {
    if stamp.len() != 14 || !stamp.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let part = |from: usize, to: usize| stamp[from..to].parse::<u32>().ok();
    let parts = (
        part(0, 4)?,
        part(4, 6)?,
        part(6, 8)?,
        part(8, 10)?,
        part(10, 12)?,
        part(12, 14)?,
    );
    let (y, mo, d, h, mi, s) = parts;
    if y < 1970 || !(1..=12).contains(&mo) || !(1..=31).contains(&d) {
        return None;
    }
    let days = days_from_civil(i64::from(y), mo, d);
    let seconds = u64::try_from(days).ok()? * 86_400
        + u64::from(h) * 3_600
        + u64::from(mi) * 60
        + u64::from(s);
    // A day past its month, an hour past 23, or a second past 59 reads back
    // as another stamp.
    (utc_ymdhms(seconds) == parts).then(|| UNIX_EPOCH + Duration::from_secs(seconds))
}

/// Days from 1970-01-01 to the UTC date `y-m-d` (Howard Hinnant civil
/// algorithm, the inverse of [`utc_ymdhms`]'s).
fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (i64::from(m) + 9) % 12;
    let doy = (153 * mp + 2) / 5 + i64::from(d) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// Calendar UTC components from Unix seconds (Howard Hinnant civil algorithm).
pub fn utc_ymdhms(seconds: u64) -> (u32, u32, u32, u32, u32, u32) {
    let mut secs = seconds;
    let days = secs / 86_400;
    secs %= 86_400;
    let h = (secs / 3_600) as u32;
    secs %= 3_600;
    let mi = (secs / 60) as u32;
    let s = (secs % 60) as u32;

    let z = days + 719_468;
    let era = z / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe + era * 400) as i64;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let mo_i = mp as i64 + if mp < 10 { 3 } else { -9 };
    let y = y + if mo_i <= 2 { 1 } else { 0 };
    (y as u32, mo_i as u32, d as u32, h, mi, s)
}

fn unix_now() -> Duration {
    // A system clock set before 1970 is not a real scenario we support; rather
    // than propagate an error through every timestamp caller, we fall back to
    // the epoch so logs/filenames stay well-formed (they just read as 1970).
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or(Duration::ZERO)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso_millis_shape() {
        let ts = utc_timestamp_iso_millis();
        assert!(ts.ends_with('Z'));
        assert!(ts.contains('.'));
        assert_eq!(ts.len(), "2026-05-29T12:00:00.010Z".len());
    }

    #[test]
    fn filename_stamp_shape() {
        let stamp = utc_filename_stamp();
        assert_eq!(stamp.len(), 14);
        assert!(stamp.chars().all(|ch| ch.is_ascii_digit()));
    }

    #[test]
    fn known_unix_second() {
        let (y, mo, d, h, mi, s) = utc_ymdhms(1_780_056_000);
        assert_eq!((y, mo, d, h, mi, s), (2026, 5, 29, 12, 0, 0));
    }

    #[test]
    fn a_filename_stamp_names_its_instant() {
        let at = |stamp: &str| {
            filename_stamp_to_time(stamp)
                .map(|time| time.duration_since(UNIX_EPOCH).unwrap().as_secs())
        };
        assert_eq!(at("19700101000000"), Some(0));
        assert_eq!(at("20260529120000"), Some(1_780_056_000));
        assert_eq!(at("20240229235959"), Some(1_709_251_199));
        for seconds in [0, 951_782_400, 1_780_056_000, 4_102_444_799] {
            let stamp = filename_stamp_at(seconds);
            assert_eq!(at(&stamp), Some(seconds), "{stamp}");
        }
        // The second after the last one of a leap February, and of a year.
        assert_eq!(filename_stamp_at(1_709_251_199 + 1), "20240301000000");
        assert_eq!(filename_stamp_at(1_798_761_599 + 1), "20270101000000");
        for wrong in [
            "20230229000000",
            "20261301000000",
            "20261200000000",
            "20261231240000",
            "20261231235960",
            "19691231235959",
            "2026123123595",
            "2026123123595x",
        ] {
            assert_eq!(at(wrong), None, "{wrong}");
        }
    }

    #[test]
    fn filename_stamp_iso_matches_the_same_second() {
        assert_eq!(
            filename_stamp_to_iso("20260529120000").as_deref(),
            Some("2026-05-29T12:00:00Z")
        );
        assert_eq!(filename_stamp_to_iso("2026052912000"), None);
        assert_eq!(filename_stamp_to_iso("2026052912000a"), None);
    }

    #[test]
    fn a_time_inside_a_file_and_its_filename_stamp_name_the_same_second() {
        assert_eq!(
            filename_stamp_to_iso_millis("20260529120000").as_deref(),
            Some("2026-05-29T12:00:00.000Z")
        );
        assert_eq!(
            iso_millis_to_filename_stamp("2026-05-29T12:00:00.010Z").as_deref(),
            Some("20260529120000")
        );
        assert_eq!(
            iso_millis_to_filename_stamp(&utc_timestamp_iso_millis()).map(|stamp| stamp.len()),
            Some(14)
        );
        for wrong in [
            "",
            "2026-05-29T12:00:00Z",
            "2026-05-29T12:00:00.010+00:00",
            "2026-05-29 12:00:00.010Z",
            "2026-13-29T12:00:00.010Z",
            "2026-02-30T12:00:00.010Z",
            "1969-12-31T23:59:59.999Z",
            "2026-05-29T12:00:00.01xZ",
            "20260529120000",
        ] {
            assert_eq!(iso_millis_to_filename_stamp(wrong), None, "{wrong}");
        }
    }
}
