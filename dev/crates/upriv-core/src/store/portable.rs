//! The name an import gives each file and folder it brings in: one every
//! system can hold, so a vault made on Linux opens on Windows and a phone,
//! and its files come back out under the same names. `@upriv/shared`
//! `portableName` mirrors [`portable_name`], and both test the cases in
//! `portable-name-cases.json`.

use std::ffi::OsStr;

use super::tree::LOGICAL_NAME_MAX;
use crate::paths::{is_refused_in_a_name, is_windows_reserved_device_name};

/// The longest extension, its dot included, that a name cut to
/// [`LOGICAL_NAME_MAX`] keeps at its end. A longer "extension" is part of
/// the name (`v1.2 the whole title…`), so the cut takes it.
const KEPT_EXTENSION_MAX: usize = 32;

/// `raw` as a name every system can hold:
///
/// 1. `\ / : * ? " < > |` and control characters become `_`;
/// 2. trailing whitespace and dots go;
/// 3. a Windows device name (`aux.txt`, `NUL`) takes `_` after its first part
///    (`aux_.txt`);
/// 4. a name over [`LOGICAL_NAME_MAX`] bytes of UTF-8 is cut between
///    characters, keeping an extension of at most 32 bytes, then checked
///    again by 2 and 3;
/// 5. a name nothing is left of is `_`.
///
/// Every other character stays, spaces inside and at the start included, so
/// a name a system holds already comes back as it is. Upriv's own names are
/// not changed here: an import numbers them, as a name already taken.
pub fn portable_name(raw: &str) -> String {
    let replaced: String = raw
        .chars()
        .map(|c| if is_refused_in_a_name(c) { '_' } else { c })
        .collect();
    let mut name = mark_reserved(strip_trailing(&replaced));
    if name.len() > LOGICAL_NAME_MAX {
        name = mark_reserved(strip_trailing(&cut_keeping_extension(&name)));
    }
    if name.is_empty() {
        name.push('_');
    }
    name
}

/// `raw`, a name the system gave, as [`portable_name`] makes it, and whether
/// that is not `raw` itself. A part of `raw` that is not Unicode becomes one
/// `_`.
pub fn portable_os_name(raw: &OsStr) -> (String, bool) {
    let (text, lossy) = os_text(raw);
    let name = portable_name(&text);
    let changed = lossy || name != text;
    (name, changed)
}

/// The longest start of `text` that holds at most `max` bytes, cut between
/// characters.
pub(crate) fn utf8_prefix(text: &str, max: usize) -> &str {
    if text.len() <= max {
        return text;
    }
    let mut end = 0;
    for (at, c) in text.char_indices() {
        if at + c.len_utf8() > max {
            break;
        }
        end = at + c.len_utf8();
    }
    &text[..end]
}

/// `name` without the whitespace and dots at its end, which Windows drops.
fn strip_trailing(name: &str) -> &str {
    name.trim_end_matches(|c: char| c == '.' || c.is_whitespace())
}

/// `name`, or a Windows device name with `_` after its first part.
fn mark_reserved(name: &str) -> String {
    if !is_windows_reserved_device_name(name) {
        return name.to_string();
    }
    let first = name.find('.').unwrap_or(name.len());
    format!("{}_{}", &name[..first], &name[first..])
}

/// `name` cut to [`LOGICAL_NAME_MAX`] bytes, keeping a short extension.
fn cut_keeping_extension(name: &str) -> String {
    if let Some(dot) = name.rfind('.').filter(|&dot| dot > 0) {
        let extension = &name[dot..];
        if extension.len() <= KEPT_EXTENSION_MAX {
            let stem = utf8_prefix(&name[..dot], LOGICAL_NAME_MAX - extension.len());
            return format!("{stem}{extension}");
        }
    }
    utf8_prefix(name, LOGICAL_NAME_MAX).to_string()
}

/// The longest start of `text` that holds at most `max` UTF-16 units, cut
/// between characters.
pub(crate) fn utf16_prefix(text: &str, max: usize) -> &str {
    let mut units = 0;
    let end = text.char_indices().find(|(_, c)| {
        units += c.len_utf16();
        units > max
    });
    end.map_or(text, |(at, _)| &text[..at])
}

/// `raw` as text, and whether a part of it was not Unicode.
#[cfg(unix)]
fn os_text(raw: &OsStr) -> (String, bool) {
    use std::os::unix::ffi::OsStrExt;
    let bytes = raw.as_bytes();
    if let Ok(text) = std::str::from_utf8(bytes) {
        return (text.to_string(), false);
    }
    let mut text = String::with_capacity(bytes.len());
    for chunk in bytes.utf8_chunks() {
        text.push_str(chunk.valid());
        if !chunk.invalid().is_empty() {
            text.push('_');
        }
    }
    (text, true)
}

/// `raw` as text, and whether a part of it was not Unicode: a surrogate
/// without its pair.
#[cfg(windows)]
fn os_text(raw: &OsStr) -> (String, bool) {
    use std::os::windows::ffi::OsStrExt;
    if let Some(text) = raw.to_str() {
        return (text.to_string(), false);
    }
    let text = char::decode_utf16(raw.encode_wide())
        .map(|unit| unit.unwrap_or('_'))
        .collect();
    (text, true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{is_skipped_on_import, is_upriv_name, numbered_name};

    fn cases() -> serde_json::Value {
        serde_json::from_str(include_str!(
            "../../../../apps/shared/src/domain/file-tree/portable-name-cases.json"
        ))
        .expect("portable-name-cases.json")
    }

    /// A long name of the cases: each `[piece, times]` repeated, joined.
    fn spelled(pieces: &serde_json::Value) -> String {
        pieces
            .as_array()
            .expect("pieces")
            .iter()
            .map(|piece| {
                let text = piece[0].as_str().expect("piece");
                let times = piece[1].as_u64().expect("times") as usize;
                text.repeat(times)
            })
            .collect()
    }

    #[test]
    fn names_follow_the_shared_cases() {
        let cases = cases();
        for case in cases["portable"].as_array().expect("portable") {
            let raw = case[0].as_str().expect("raw");
            let portable = case[1].as_str().expect("portable");
            assert_eq!(portable_name(raw), portable, "{raw:?}");
            // The rule leaves its own answer as it is.
            assert_eq!(portable_name(portable), portable, "{portable:?}");
        }
        for case in cases["long"].as_array().expect("long") {
            let raw = spelled(&case["raw"]);
            let portable = spelled(&case["portable"]);
            assert_eq!(portable_name(&raw), portable, "{raw:?}");
            assert!(portable.len() <= LOGICAL_NAME_MAX);
            assert_eq!(portable_name(&portable), portable);
        }
        for case in cases["numbered"].as_array().expect("numbered") {
            let name = spelled(&case["name"]);
            let number = case["number"].as_u64().expect("number") as usize;
            let folder = case["folder"].as_bool().expect("folder");
            let numbered = spelled(&case["numbered"]);
            assert_eq!(numbered_name(&name, number, folder), numbered, "{name:?}");
            assert!(numbered.len() <= LOGICAL_NAME_MAX);
        }
        for path in cases["skipped"].as_array().expect("skipped") {
            assert!(is_skipped_on_import(path.as_str().expect("path")), "{path}");
        }
        for path in cases["imported"].as_array().expect("imported") {
            assert!(
                !is_skipped_on_import(path.as_str().expect("path")),
                "{path}"
            );
        }
        for path in cases["upriv"].as_array().expect("upriv") {
            assert!(is_upriv_name(path.as_str().expect("path")), "{path}");
        }
        for path in cases["free"].as_array().expect("free") {
            assert!(!is_upriv_name(path.as_str().expect("path")), "{path}");
        }
    }

    #[test]
    fn every_name_the_rule_gives_is_one_the_index_holds() {
        let cases = cases();
        let raws = cases["portable"]
            .as_array()
            .expect("portable")
            .iter()
            .map(|case| case[0].as_str().expect("raw").to_string())
            .chain(
                cases["long"]
                    .as_array()
                    .expect("long")
                    .iter()
                    .map(|case| spelled(&case["raw"])),
            );
        for raw in raws {
            let name = portable_name(&raw);
            assert!(
                crate::store::child_logical_path("", &name).is_ok(),
                "{raw:?} gave {name:?}"
            );
            assert!(!is_windows_reserved_device_name(&name), "{name:?}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_name_that_is_not_unicode_has_each_bad_part_become_one_underscore() {
        use std::os::unix::ffi::OsStrExt;
        // `\xe9` starts a character the space does not finish; `\xff` and
        // `\xfe` start none.
        let raw = OsStr::from_bytes(b"caf\xe9 \xff\xfe.txt");
        assert_eq!(portable_os_name(raw), ("caf_ __.txt".to_string(), true));
        let fine = OsStr::from_bytes("café.txt".as_bytes());
        assert_eq!(portable_os_name(fine), ("café.txt".to_string(), false));
        let changed = OsStr::from_bytes(b"a:b");
        assert_eq!(portable_os_name(changed), ("a_b".to_string(), true));
    }
}
