//! Padmé rounding, for Hide file sizes: a length rounded up so that only its
//! leading bits stay, about the logarithm of its logarithm of them, and the
//! rest are zero. A rounded length tells little more than its order of
//! magnitude. It costs at most 12.5% over a length under 256 bytes, 6.25%
//! under 64 KiB, 3.1% up to 4 GiB, and 1.6% above.

/// `len` rounded up by Padmé: with `E = ⌊log2 len⌋` and `S = ⌊log2 E⌋ + 1`,
/// the next multiple of `2^(E − S)`. A length below 2 stays as it is, and so
/// does one no multiple at or above fits in 64 bits.
pub(crate) fn padme(len: u64) -> u64 {
    let mask = low_bits(len);
    len.checked_add(mask).map_or(len, |up| up & !mask)
}

/// The largest Padmé value at or below `len`: what a padded file may reach
/// where no file may pass `len` bytes.
pub(crate) fn padme_floor(len: u64) -> u64 {
    len & !low_bits(len)
}

/// The bits Padmé clears in a length of the same order as `len`, as a mask:
/// none below 2.
fn low_bits(len: u64) -> u64 {
    if len < 2 {
        return 0;
    }
    let exponent = u64::from(len.ilog2());
    let bits = u64::from(exponent.ilog2()) + 1;
    (1u64 << (exponent - bits)) - 1
}

/// The length a plaintext of `len` bytes is padded to, so that once sealed,
/// which adds `overhead` bytes, it is a Padmé value.
pub(crate) fn padded_len(len: u64, overhead: u64) -> u64 {
    padme(len.saturating_add(overhead)).saturating_sub(overhead)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn padme_rounds_up_to_few_leading_bits() {
        assert_eq!(padme(5_000), 5_120);
        assert_eq!(padme(3_000_000), 3_014_656);
        assert_eq!(padme(1_000_000_000), 1_006_632_960);
        for len in [0, 1, 2, 3] {
            assert_eq!(padme(len), len);
        }
        assert_eq!(padme(u64::MAX), u64::MAX);
    }

    /// Never below the length, and within the bounds Padmé gives: 12.5% up
    /// to 255 bytes, 6.25% under 64 KiB, 3.1% up to 4 GiB.
    #[test]
    fn padme_stays_within_its_overhead() {
        let mut len = 2u64;
        while len < 1 << 40 {
            for at in [len, len + 1, len * 3 / 2, len * 2 - 1] {
                let rounded = padme(at);
                assert!(rounded >= at, "{at}");
                let bound = match at {
                    0..256 => 8,
                    256..65_536 => 16,
                    _ => 32,
                };
                assert!(rounded - at <= at / bound, "{at} → {rounded}");
                assert_eq!(padme(rounded), rounded, "a rounded length stays");
            }
            len *= 2;
        }
    }

    /// The floor is a Padmé value, never above the length, and the next
    /// Padmé value is past the length.
    #[test]
    fn the_floor_is_the_largest_padme_value_at_or_below() {
        for len in [
            0u64,
            1,
            2,
            4_097,
            5_000,
            1 << 20,
            u32::MAX as u64,
            u64::MAX >> 1,
        ] {
            let floor = padme_floor(len);
            assert!(floor <= len, "{len}");
            assert_eq!(padme(floor), floor, "{len}");
            if floor < len {
                assert!(padme(floor + 1) > len, "{len}");
            }
        }
        assert_eq!(padme_floor(5_120), 5_120);
        assert_eq!(padme_floor(5_119), 4_864);
        // FAT32's limit: a padded file stays below 4 GiB by one step.
        assert_eq!(padme_floor(u32::MAX as u64), (1 << 32) - (1 << 26));
    }

    #[test]
    fn a_padded_plaintext_seals_to_a_padme_length() {
        for len in [0u64, 1, 100, 4_000, 123_456, 9_999_999] {
            for overhead in [32u64, 40] {
                let sealed = padded_len(len, overhead) + overhead;
                assert_eq!(padme(sealed), sealed);
                assert!(padded_len(len, overhead) >= len);
            }
        }
    }
}
