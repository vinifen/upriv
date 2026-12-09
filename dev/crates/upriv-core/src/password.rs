//! Random password generation for vault creation, password changes, and `.7z` exports.
//!
//! Uses the operating system CSPRNG ([`rand::rngs::OsRng`]) with uniform sampling
//! across a readable ASCII alphabet that excludes whitespace, quotes, slashes,
//! brackets, commas, periods, dead-key symbols, and visually ambiguous glyphs
//! (`0`, `O`, `1`, `l`, `I`, `|`).

use rand::distributions::{Distribution, Uniform};
use rand::rngs::OsRng;
use zeroize::Zeroizing;

/// Default generated password length for a vault (Argon2id-protected `store/`).
pub const VAULT_PASSWORD_LENGTH: usize = 18;

/// Default generated password length for a `.7z` export (no Argon2id KDF).
pub const SEVEN_ZIP_PASSWORD_LENGTH: usize = 20;

/// Minimum and maximum accepted lengths for [`generate_password`].
pub const PASSWORD_LENGTH_MIN: usize = 12;
pub const PASSWORD_LENGTH_MAX: usize = 128;

const UPPER: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ";
const LOWER: &[u8] = b"abcdefghijkmnopqrstuvwxyz";
const DIGITS: &[u8] = b"23456789";
const SYMBOLS: &[u8] = b"!@#$%&*-_=+?";

const ALPHABET: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%&*-_=+?";

/// Minimum number of distinct characters required in a generated password.
const MIN_DISTINCT_CHARS: usize = 8;

/// Generate a random password of `length` characters (`PASSWORD_LENGTH_MIN..=PASSWORD_LENGTH_MAX`).
///
/// Every position is drawn uniformly from [`ALPHABET`] using [`OsRng`]. Candidates
/// that lack any character class (uppercase, lowercase, digit, symbol) or have
/// fewer than [`MIN_DISTINCT_CHARS`] unique characters are discarded and redrawn.
/// The returned buffer is zeroized when dropped.
pub fn generate_password(length: usize) -> Option<Zeroizing<String>> {
    if !(PASSWORD_LENGTH_MIN..=PASSWORD_LENGTH_MAX).contains(&length) {
        return None;
    }

    let dist = Uniform::new(0, ALPHABET.len());
    let mut rng = OsRng;
    let mut bytes = Zeroizing::new(Vec::with_capacity(length));

    loop {
        bytes.clear();
        for _ in 0..length {
            bytes.push(ALPHABET[dist.sample(&mut rng)]);
        }
        if meets_mix(&bytes) {
            let text = String::from_utf8(std::mem::take(&mut *bytes))
                .expect("ALPHABET contains only ASCII");
            return Some(Zeroizing::new(text));
        }
    }
}

fn meets_mix(bytes: &[u8]) -> bool {
    let mut has_upper = false;
    let mut has_lower = false;
    let mut has_digit = false;
    let mut has_symbol = false;
    // Bitmask over ASCII bytes: stays in a register rather than placing
    // unzeroized password bytes in a heap collection.
    let mut seen: u128 = 0;

    for &byte in bytes {
        if byte < 128 {
            seen |= 1u128 << byte;
        }
        if UPPER.contains(&byte) {
            has_upper = true;
        } else if LOWER.contains(&byte) {
            has_lower = true;
        } else if DIGITS.contains(&byte) {
            has_digit = true;
        } else if SYMBOLS.contains(&byte) {
            has_symbol = true;
        }
    }

    has_upper
        && has_lower
        && has_digit
        && has_symbol
        && (seen.count_ones() as usize) >= MIN_DISTINCT_CHARS
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use super::*;

    #[test]
    fn alphabet_is_exact_union_without_ambiguous_or_awkward_chars() {
        let mut combined = Vec::new();
        combined.extend_from_slice(UPPER);
        combined.extend_from_slice(LOWER);
        combined.extend_from_slice(DIGITS);
        combined.extend_from_slice(SYMBOLS);
        assert_eq!(combined.as_slice(), ALPHABET);
        assert_eq!(ALPHABET.len(), 69);

        let unique: HashSet<u8> = ALPHABET.iter().copied().collect();
        assert_eq!(unique.len(), ALPHABET.len());

        for forbidden in b" ,.;:'\"`\\/|<>()[]{}^~0O1lI" {
            assert!(
                !ALPHABET.contains(forbidden),
                "unexpected character in alphabet: {}",
                *forbidden as char
            );
        }
    }

    #[test]
    fn generates_vault_and_seven_zip_passwords_with_required_mix() {
        for length in [
            PASSWORD_LENGTH_MIN,
            VAULT_PASSWORD_LENGTH,
            SEVEN_ZIP_PASSWORD_LENGTH,
            32,
        ] {
            for _ in 0..40 {
                let password = generate_password(length).unwrap();
                assert_eq!(password.len(), length);
                assert!(password.bytes().all(|byte| ALPHABET.contains(&byte)));
                assert!(meets_mix(password.as_bytes()));
            }
        }
    }

    #[test]
    fn generates_distinct_passwords() {
        let samples: HashSet<String> = (0..100)
            .map(|_| {
                generate_password(VAULT_PASSWORD_LENGTH)
                    .unwrap()
                    .to_string()
            })
            .collect();
        assert_eq!(samples.len(), 100);
    }

    #[test]
    fn rejects_lengths_outside_range() {
        assert!(generate_password(0).is_none());
        assert!(generate_password(PASSWORD_LENGTH_MIN - 1).is_none());
        assert!(generate_password(PASSWORD_LENGTH_MAX + 1).is_none());
    }

    #[test]
    fn meets_mix_requires_all_classes_and_eight_distinct_characters() {
        assert!(!meets_mix(b"Aa2!Aa2!Aa2!"));
        assert!(meets_mix(b"Ab3!Cd4@Ef5#"));
    }
}
