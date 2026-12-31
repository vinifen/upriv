//! A vault's id: the folder form of its name.
//!
//! The id is the name of the vault's folder on every system, so a character
//! changes only where a system would hide it, refuse it, or take two of them
//! for one: capital letters, accents on the letters A to Z, spaces, a dot at
//! the start, emoji, and characters nobody sees. The same rule is in
//! TypeScript (`domain/vault/vaultId.ts`), and both run
//! `vault-id-cases.json`.

use unicode_normalization::char::is_combining_mark;
use unicode_normalization::UnicodeNormalization;

use super::{is_refused_in_a_name, is_windows_reserved_device_name, VAULT_NAME_MAX_LEN};
use crate::folder_list::{BACKUPS_FOLDER_NAME, UNLOCKED_FOLDER_NAME};

/// The emoji of Unicode from U+2190 up, and the whole of U+1F000 to U+1FFFF,
/// where new ones come. A table of Upriv's own: the lists of a system or a
/// language change with their Unicode version, and an id would with them.
fn is_emoji(c: char) -> bool {
    matches!(c, '\u{2194}'..='\u{2199}' | '\u{21A9}'..='\u{21AA}' | '\u{231A}'..='\u{231B}' | '\u{2328}' | '\u{23CF}' | '\u{23E9}'..='\u{23F3}' | '\u{23F8}'..='\u{23FA}' | '\u{24C2}' | '\u{25AA}'..='\u{25AB}' | '\u{25B6}' | '\u{25C0}' | '\u{25FB}'..='\u{25FE}' | '\u{2600}'..='\u{2604}' | '\u{260E}' | '\u{2611}' | '\u{2614}'..='\u{2615}' | '\u{2618}' | '\u{261D}' | '\u{2620}' | '\u{2622}'..='\u{2623}' | '\u{2626}' | '\u{262A}' | '\u{262E}'..='\u{262F}' | '\u{2638}'..='\u{263A}' | '\u{2640}' | '\u{2642}' | '\u{2648}'..='\u{2653}' | '\u{265F}'..='\u{2660}' | '\u{2663}' | '\u{2665}'..='\u{2666}' | '\u{2668}' | '\u{267B}' | '\u{267E}'..='\u{267F}' | '\u{2692}'..='\u{2697}' | '\u{2699}' | '\u{269B}'..='\u{269C}' | '\u{26A0}'..='\u{26A1}' | '\u{26A7}' | '\u{26AA}'..='\u{26AB}' | '\u{26B0}'..='\u{26B1}' | '\u{26BD}'..='\u{26BE}' | '\u{26C4}'..='\u{26C5}' | '\u{26C8}' | '\u{26CE}'..='\u{26CF}' | '\u{26D1}' | '\u{26D3}'..='\u{26D4}' | '\u{26E9}'..='\u{26EA}' | '\u{26F0}'..='\u{26F5}' | '\u{26F7}'..='\u{26FA}' | '\u{26FD}' | '\u{2702}' | '\u{2705}' | '\u{2708}'..='\u{270D}' | '\u{270F}' | '\u{2712}' | '\u{2714}' | '\u{2716}' | '\u{271D}' | '\u{2721}' | '\u{2728}' | '\u{2733}'..='\u{2734}' | '\u{2744}' | '\u{2747}' | '\u{274C}' | '\u{274E}' | '\u{2753}'..='\u{2755}' | '\u{2757}' | '\u{2763}'..='\u{2764}' | '\u{2795}'..='\u{2797}' | '\u{27A1}' | '\u{27B0}' | '\u{27BF}' | '\u{2934}'..='\u{2935}' | '\u{2B05}'..='\u{2B07}' | '\u{2B1B}'..='\u{2B1C}' | '\u{2B50}' | '\u{2B55}' | '\u{3030}' | '\u{303D}' | '\u{3297}' | '\u{3299}' | '\u{1F000}'..='\u{1FFFF}')
}

/// Characters that take no room on the screen.
fn is_invisible(c: char) -> bool {
    matches!(c, '\u{AD}' | '\u{34F}' | '\u{61C}' | '\u{115F}'..='\u{1160}' | '\u{17B4}'..='\u{17B5}' | '\u{180B}'..='\u{180F}' | '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2060}'..='\u{206F}' | '\u{3164}' | '\u{FE00}'..='\u{FE0F}' | '\u{FEFF}' | '\u{FFA0}' | '\u{FFF0}'..='\u{FFF8}' | '\u{1BCA0}'..='\u{1BCA3}' | '\u{1D173}'..='\u{1D17A}' | '\u{E0000}'..='\u{E0FFF}')
}

fn is_skin_tone(c: char) -> bool {
    matches!(c, '\u{1F3FB}'..='\u{1F3FF}')
}

/// Two of them, side by side, are one flag.
fn is_flag_letter(c: char) -> bool {
    matches!(c, '\u{1F1E6}'..='\u{1F1FF}')
}

/// Joins the emoji beside it into one.
const JOINER: char = '\u{200D}';
/// The box around a number: U+0031 U+FE0F U+20E3 is one key.
const KEYCAP: char = '\u{20E3}';

/// What the person sees at one place of a name.
enum Seen {
    /// One emoji, however many characters it is made of.
    Emoji,
    /// A character nobody sees, outside an emoji.
    Nothing,
    Char(char),
}

/// Take what is seen at `at`, and leave `at` after it.
fn take_seen(chars: &[char], at: &mut usize) -> Seen {
    let c = chars[*at];
    *at += 1;
    if is_invisible(c) || c == KEYCAP {
        return Seen::Nothing;
    }
    if !is_emoji(c) {
        return Seen::Char(c);
    }
    if is_flag_letter(c) && chars.get(*at).copied().is_some_and(is_flag_letter) {
        *at += 1;
    }
    while let Some(&next) = chars.get(*at) {
        if !(is_invisible(next) || is_skin_tone(next) || is_combining_mark(next)) {
            break;
        }
        *at += 1;
        if next == JOINER && chars.get(*at).copied().is_some_and(is_emoji) {
            *at += 1;
        }
    }
    Seen::Emoji
}

/// The lowercase letter from A to Z under `c`, whatever its accents.
fn plain_letter(c: char) -> Option<char> {
    let base = std::iter::once(c).nfd().next()?;
    base.is_ascii_alphabetic()
        .then(|| base.to_ascii_lowercase())
}

/// `c` in lowercase, or as it is when its lowercase is more than one character.
fn lowercase(c: char) -> char {
    let mut lower = c.to_lowercase();
    match (lower.next(), lower.next()) {
        (Some(one), None) => one,
        _ => c,
    }
}

/// The id of a vault named `name`: as many characters as the person sees in
/// it. Empty when nothing of it is seen.
pub fn vault_id_of(name: &str) -> String {
    let chars: Vec<char> = name.nfc().collect();
    let mut id = String::with_capacity(name.len());
    let mut at = 0;
    while at < chars.len() {
        if let Some(letter) = plain_letter(chars[at]) {
            id.push(letter);
            at += 1;
            // Accents that compose with no letter, and what hides among them.
            while chars
                .get(at)
                .is_some_and(|&c| is_combining_mark(c) || is_invisible(c))
            {
                at += 1;
            }
            continue;
        }
        match take_seen(&chars, &mut at) {
            Seen::Emoji => id.push('_'),
            Seen::Nothing => {}
            Seen::Char(c) if c.is_whitespace() => id.push('-'),
            // Linux and macOS hide a folder that starts with a dot.
            Seen::Char('.') if id.is_empty() => id.push('-'),
            Seen::Char(c) => id.push(lowercase(c)),
        }
    }
    id.nfc().collect()
}

/// `name` as the name of a file Upriv makes: each emoji is `_`, and
/// characters nobody sees go. The rest stays as the person wrote it.
pub(crate) fn text_for_file_name(name: &str) -> String {
    let chars: Vec<char> = name.nfc().collect();
    let mut text = String::with_capacity(name.len());
    let mut at = 0;
    while at < chars.len() {
        match take_seen(&chars, &mut at) {
            Seen::Emoji => text.push('_'),
            Seen::Nothing => {}
            Seen::Char(c) => text.push(c),
        }
    }
    text.nfc().collect()
}

/// Whether `id` is the id of a name a vault may have: within the length of a
/// name, with no dot at its end, and not the name of one of Upriv's own
/// folders or of a Windows device. It is then the name of one folder, never a
/// path.
pub(crate) fn vault_id_is_valid(id: &str) -> bool {
    is_vault_id_part(id)
        && !id.ends_with('.')
        && id.encode_utf16().count() <= VAULT_NAME_MAX_LEN
        && ![BACKUPS_FOLDER_NAME, UNLOCKED_FOLDER_NAME].contains(&id)
        && !is_windows_reserved_device_name(id)
}

/// Whether `part` may be the start of a vault id, cut between characters.
pub(crate) fn is_vault_id_part(part: &str) -> bool {
    !part.is_empty() && !part.contains(is_refused_in_a_name) && vault_id_of(part) == part
}

/// What two ids share when some system takes them for one folder: Windows, a
/// Mac, and a phone's storage each join their own letters (`straße` and
/// `strasse`), and a data folder moves between them all.
pub(crate) fn vault_id_key(id: &str) -> String {
    let folded = id.nfd().collect::<String>().to_uppercase().to_lowercase();
    folded.nfd().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Cases {
        ids: Vec<IdCase>,
        keys: Vec<KeyCase>,
        file_names: Vec<FileNameCase>,
        emoji: Vec<String>,
        invisible: Vec<String>,
    }

    #[derive(serde::Deserialize)]
    struct IdCase {
        name: String,
        id: String,
    }

    #[derive(serde::Deserialize)]
    struct KeyCase {
        a: String,
        b: String,
        same: bool,
    }

    #[derive(serde::Deserialize)]
    struct FileNameCase {
        name: String,
        text: String,
    }

    fn cases() -> Cases {
        serde_json::from_str(include_str!(
            "../../../../apps/shared/src/domain/vault/vault-id-cases.json"
        ))
        .unwrap()
    }

    fn every_char() -> impl Iterator<Item = char> {
        '\0'..=char::MAX
    }

    /// Whether `c` is in one of the hexadecimal `ranges`.
    fn listed(ranges: &[String]) -> impl Fn(char) -> bool {
        let ranges: Vec<_> = ranges
            .iter()
            .map(|range| {
                let (first, last) = range.split_once('-').unwrap_or((range, range));
                let code = |hex| u32::from_str_radix(hex, 16).unwrap();
                code(first)..=code(last)
            })
            .collect();
        move |c| ranges.iter().any(|range| range.contains(&u32::from(c)))
    }

    #[test]
    fn the_tables_are_the_ones_of_the_shared_list() {
        let cases = cases();
        let (emoji, invisible) = (listed(&cases.emoji), listed(&cases.invisible));
        for c in every_char() {
            assert_eq!(is_emoji(c), emoji(c), "{:x}", u32::from(c));
            assert_eq!(is_invisible(c), invisible(c), "{:x}", u32::from(c));
        }
    }

    #[test]
    fn a_name_gives_its_id_however_its_letters_are_written() {
        for IdCase { name, id } in cases().ids {
            assert_eq!(vault_id_of(&name), id, "{name:?}");
            let decomposed: String = name.nfd().collect();
            assert_eq!(vault_id_of(&decomposed), id, "{name:?} decomposed");
            assert_eq!(vault_id_of(&id), id, "{id:?} again");
        }
    }

    #[test]
    fn ids_that_some_system_takes_for_one_folder_share_a_key() {
        for KeyCase { a, b, same } in cases().keys {
            assert_eq!(vault_id_key(&a) == vault_id_key(&b), same, "{a:?} {b:?}");
            assert!(is_vault_id_part(&a) && is_vault_id_part(&b), "{a:?} {b:?}");
        }
    }

    #[test]
    fn a_file_name_keeps_the_name_but_its_emoji() {
        for FileNameCase { name, text } in cases().file_names {
            assert_eq!(text_for_file_name(&name), text, "{name:?}");
        }
    }

    /// Alone, after a letter, and before one: an id is the id of itself, and
    /// no longer than the composed name it came from.
    #[test]
    fn an_id_is_its_own_id_for_every_character() {
        for c in every_char() {
            for name in [
                format!("{c}"),
                format!("e{c}"),
                format!("{c}x"),
                format!("写{c}"),
            ] {
                let id = vault_id_of(&name);
                assert_eq!(vault_id_of(&id), id, "{name:?}");
                let units = |text: &str| text.encode_utf16().count();
                let composed: String = name.nfc().collect();
                assert!(units(&id) <= units(&composed), "{name:?}");
                assert_eq!(
                    vault_id_key(&vault_id_key(&id)),
                    vault_id_key(&id),
                    "{name:?}"
                );
            }
        }
    }

    #[test]
    fn an_id_is_valid_when_a_vault_can_have_it() {
        for id in [
            "work",
            "写真",
            "c#",
            "!!!",
            "_-familia",
            "_",
            "a-&-b",
            "-hidden",
            "c-",
        ] {
            assert!(vault_id_is_valid(id), "{id}");
        }
        assert!(vault_id_is_valid(&"写".repeat(VAULT_NAME_MAX_LEN)));
        assert!(!vault_id_is_valid(&"a".repeat(VAULT_NAME_MAX_LEN + 1)));
        for id in [
            "",
            "Work",
            "a b",
            ".hidden",
            "ação",
            "📷",
            "a\u{200b}",
            "con",
            "com¹",
            "nul.txt",
            "upriv-backups",
            "upriv-unlocked",
            ".",
            "..",
            "a/b",
            "a\\b",
            "c:x",
            "a.",
            "a?",
            "a\u{7f}b",
        ] {
            assert!(!vault_id_is_valid(id), "{id}");
        }
        let decomposed: String = "한국".nfd().collect();
        assert!(!vault_id_is_valid(&decomposed));
    }
}
