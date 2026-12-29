//! Argon2id (SECURITY-CRYPTO): the cost a vault opens with, chosen at create
//! and kept in its header and every key copy, and the derive of the key a
//! password gives under it.
//!
//! Every vault uses exactly [`ARGON2_LANES`] lanes. The lanes are part of
//! the vault, like its memory and passes, so a device computes them with as
//! many threads as it has, up to that count, and the thread count never
//! changes the key. The memory and the passes are the person's choice, never
//! picked from the device.

use argon2::{Algorithm, Argon2, Block, Params, Version};
use rayon::iter::{IndexedParallelIterator, IntoParallelIterator, ParallelIterator};
use serde::{Deserialize, Serialize};
use zeroize::{Zeroize, Zeroizing};

use super::locked::LockedPage;
use crate::error::{Result, UprivError};
use crate::sys_memory::mem_available_bytes;

/// Lanes of every derive. Up to this many cores work on one derive; a device
/// with fewer computes the same lanes on fewer threads.
pub const ARGON2_LANES: u32 = 4;
/// The least memory a vault opens with, in MiB.
pub const MIN_KDF_MEMORY_MIB: u32 = 32;
/// The most memory a vault opens with, in MiB (8 GiB).
pub const MAX_KDF_MEMORY_MIB: u32 = 8192;
/// The most passes over that memory.
pub const MAX_KDF_PASSES: u32 = 64;

/// Free RAM a derive leaves to the rest of the system beyond its own memory.
const FREE_RAM_MARGIN: u64 = 64 * 1024 * 1024;

/// The cost of a vault's derive: the memory to open it, in whole MiB from
/// [`MIN_KDF_MEMORY_MIB`] to [`MAX_KDF_MEMORY_MIB`], and the passes over that
/// memory, from 1 to [`MAX_KDF_PASSES`]. Only [`KdfCost::new`] and
/// [`KdfCost::from_header`] make one, so a cost out of range never reaches a
/// derive. The wire carries `{ "memoryMib", "passes" }`, read through
/// [`KdfCost::new`]: a request out of range fails to parse.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", try_from = "KdfCostWire")]
pub struct KdfCost {
    memory_mib: u32,
    passes: u32,
}

/// [`KdfCost`] as a request carries it, before its numbers are checked.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct KdfCostWire {
    memory_mib: u32,
    passes: u32,
}

impl TryFrom<KdfCostWire> for KdfCost {
    type Error = &'static str;

    fn try_from(wire: KdfCostWire) -> std::result::Result<Self, Self::Error> {
        Self::new(wire.memory_mib, wire.passes).ok_or("unlock effort out of range")
    }
}

impl KdfCost {
    /// 256 MiB and 8 passes.
    pub const DEFAULT: Self = Self {
        memory_mib: 256,
        passes: 8,
    };

    /// The cost of `memory_mib` MiB and `passes` passes, or `None` when either
    /// is out of range.
    pub const fn new(memory_mib: u32, passes: u32) -> Option<Self> {
        if memory_mib < MIN_KDF_MEMORY_MIB
            || memory_mib > MAX_KDF_MEMORY_MIB
            || passes == 0
            || passes > MAX_KDF_PASSES
        {
            return None;
        }
        Some(Self { memory_mib, passes })
    }

    /// The cost a header block or a key copy states as Argon2's `m` (KiB),
    /// `t`, and `p`: `Some` only for exactly [`ARGON2_LANES`] lanes and a
    /// whole MiB, with both numbers in range.
    pub const fn from_header(memory_kib: u32, time_cost: u32, parallelism: u32) -> Option<Self> {
        if parallelism != ARGON2_LANES || !memory_kib.is_multiple_of(1024) {
            return None;
        }
        Self::new(memory_kib / 1024, time_cost)
    }

    pub const fn memory_mib(self) -> u32 {
        self.memory_mib
    }

    pub const fn passes(self) -> u32 {
        self.passes
    }

    /// Argon2's `m`. 8 GiB is 8,388,608 KiB, far inside `u32`.
    pub const fn memory_kib(self) -> u32 {
        self.memory_mib * 1024
    }

    /// The memory in bytes, as `u64`: a 32-bit build cannot hold 8 GiB in
    /// `usize`.
    pub const fn memory_bytes(self) -> u64 {
        self.memory_mib as u64 * 1024 * 1024
    }

    /// True when a guess costs less against `self` than against `other` in
    /// either number: less memory or fewer passes.
    pub fn weaker_than(self, other: Self) -> bool {
        self.memory_mib < other.memory_mib || self.passes < other.passes
    }

    /// True when `self` asks more of one number than `other` and less of
    /// neither.
    pub fn stronger_than(self, other: Self) -> bool {
        self != other && !self.weaker_than(other)
    }
}

/// Argon2's working memory (~`m` bytes), wiped when it drops, whether the
/// derive finished, failed, or panicked: its last block is one hash away from
/// the KEK, so leftover bytes would open the vault with no password guess.
///
/// The wipe runs after the derive, one pass over the blocks. It takes nothing
/// from the memory and passes every guess still pays. `Zeroizing<Vec<_>>`
/// would wipe the whole buffer a second time, a byte at a time, as spare
/// capacity once the vector is cleared; this buffer has none to wipe.
struct Argon2Memory(Vec<Block>);

impl Argon2Memory {
    /// `block_count` blocks, reserved exactly, then touched on the derive's
    /// pool, so the system hands the pages over on every thread at once and
    /// an overcommitting host fails here, when it can, before the derive.
    /// `None` when the reservation fails, so the caller answers
    /// [`UprivError::InsufficientRam`] instead of the process aborting.
    fn try_new(block_count: usize) -> Option<Self> {
        let mut blocks = Vec::new();
        blocks.try_reserve_exact(block_count).ok()?;
        (0..block_count)
            .into_par_iter()
            .map(|_| Block::default())
            .collect_into_vec(&mut blocks);
        Some(Self(blocks))
    }

    fn wipe(&mut self) {
        self.0.iter_mut().zeroize();
    }
}

impl Drop for Argon2Memory {
    fn drop(&mut self) {
        self.wipe();
    }
}

pub const KEK_LEN: usize = 32;
pub const SALT_LEN: usize = 16;

/// The key a password derives to lock and open one header block's keyring.
/// Stored in a page-locked, zeroized region so the kernel does not swap it.
pub type Kek = LockedPage<[u8; KEK_LEN]>;

/// Password bytes normalized to Unicode NFC when valid UTF-8, with zero
/// extra allocation on the ASCII / already-NFC fast path.
pub(crate) enum NormalizedPassword<'a> {
    Borrowed(&'a [u8]),
    Owned(Zeroizing<Vec<u8>>),
}

impl<'a> NormalizedPassword<'a> {
    pub(crate) fn as_bytes(&self) -> &[u8] {
        match self {
            Self::Borrowed(bytes) => bytes,
            Self::Owned(bytes) => bytes.as_slice(),
        }
    }
}

/// How many times longer NFC makes a UTF-8 text at most. Room for all of it
/// from the start means the buffer never grows, which would leave a copy of
/// the password's start in freed memory.
const NFC_GROWTH_MAX: usize = 3;

/// Normalize UTF-8 passwords to Unicode NFC so accented characters typed on
/// macOS/iOS (NFD) and Linux/Windows (NFC) derive the exact same KEK.
/// Non-UTF-8 byte slices pass through verbatim. Never trims whitespace.
pub(crate) fn normalize_password(password: &[u8]) -> NormalizedPassword<'_> {
    use unicode_normalization::{is_nfc_quick, IsNormalized, UnicodeNormalization};
    if let Ok(text) = std::str::from_utf8(password) {
        if !text.is_ascii() && is_nfc_quick(text.chars()) != IsNormalized::Yes {
            let mut normalized = String::with_capacity(text.len() * NFC_GROWTH_MAX);
            normalized.extend(text.nfc());
            return NormalizedPassword::Owned(Zeroizing::new(normalized.into_bytes()));
        }
    }
    NormalizedPassword::Borrowed(password)
}

/// Whether two passwords normalize to the same KDF input bytes.
pub(crate) fn passwords_equal(a: &[u8], b: &[u8]) -> bool {
    normalize_password(a).as_bytes() == normalize_password(b).as_bytes()
}

/// Derive the KEK of `password` under `salt` at `cost`. Valid UTF-8
/// passwords are normalized to Unicode NFC (no whitespace trim); empty
/// passwords are rejected.
///
/// The free RAM must hold the memory before any of it is reserved: without
/// it, Linux and Android can kill the process instead of answering, and
/// Argon2's memory on swap makes the derive crawl and leaves bytes one hash
/// from the key on the disk. A system that reports no free RAM goes on. The
/// lanes then run on a pool of at most [`ARGON2_LANES`] threads made for
/// this derive and dropped with it, never the global pool, so an unlock
/// takes no more cores than its lanes.
pub fn derive_kek(password: &[u8], salt: &[u8], cost: KdfCost) -> Result<Kek> {
    let kek = derive_kek_with(
        password,
        salt,
        cost,
        mem_available_bytes(),
        argon2_threads(),
    )?;
    #[cfg(test)]
    let kek = flipped_when_asked(kek);
    #[cfg(test)]
    DERIVED_KEKS.with(|count| count.set(count.get() + 1));
    Ok(kek)
}

#[cfg(test)]
thread_local! {
    /// Keys still to come out with a bit flipped on this thread.
    static FLIPPED_KEKS: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
    /// Keys this thread derived.
    static DERIVED_KEKS: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
}

/// How many keys this thread derived so far.
#[cfg(test)]
pub(crate) fn derive_count() -> u32 {
    DERIVED_KEKS.with(std::cell::Cell::get)
}

/// Make the next `count` keys this thread derives come out with one bit
/// flipped, as from a derive that faulty RAM changed.
#[cfg(test)]
pub(crate) fn flip_derived_keks(count: u32) {
    FLIPPED_KEKS.with(|left| left.set(count));
}

#[cfg(test)]
fn flipped_when_asked(mut kek: Kek) -> Kek {
    if FLIPPED_KEKS.with(|left| left.replace(left.get().saturating_sub(1)) > 0) {
        kek.as_mut()[0] ^= 1;
    }
    kek
}

/// [`derive_kek`] with the free RAM read and the thread count given.
fn derive_kek_with(
    password: &[u8],
    salt: &[u8],
    cost: KdfCost,
    available: Option<u64>,
    threads: usize,
) -> Result<Kek> {
    if password.is_empty() {
        return Err(UprivError::WrongPassword);
    }
    let needed = cost.memory_bytes().saturating_add(FREE_RAM_MARGIN);
    if available.is_some_and(|free| free < needed) {
        return Err(UprivError::InsufficientRam { needed, available });
    }
    let normalized = normalize_password(password);
    let params = Params::new(
        cost.memory_kib(),
        cost.passes(),
        ARGON2_LANES,
        Some(KEK_LEN),
    )
    .map_err(|error| UprivError::VaultStoreInvalid {
        path: std::path::PathBuf::from("header/vault.header"),
        detail: format!("invalid Argon2id params: {error}"),
    })?;
    let block_count = params.block_count();
    // Version 0x13 is hardcoded, not in header/AAD. Putting it in AAD is a format bump.
    let argon2 = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    // Past the check, a memory the device does not give says no size: the
    // free RAM read before may well be more than `needed` (a 32-bit build,
    // a commit limit reached).
    let not_given = UprivError::InsufficientRam {
        needed,
        available: None,
    };
    argon2_pool(threads)?.install(|| {
        let mut memory = Argon2Memory::try_new(block_count).ok_or(not_given)?;
        let mut kek = Kek::new([0u8; KEK_LEN]);
        match argon2.hash_password_into_with_memory(
            normalized.as_bytes(),
            salt,
            kek.as_mut(),
            memory.0.as_mut_slice(),
        ) {
            Ok(()) => Ok(kek),
            Err(argon2::Error::MemoryTooLittle) | Err(argon2::Error::MemoryTooMuch) => {
                Err(UprivError::InsufficientRam {
                    needed,
                    available: None,
                })
            }
            Err(error) => Err(UprivError::VaultStoreInvalid {
                path: std::path::PathBuf::from("header/vault.header"),
                detail: format!("Argon2id failed: {error}"),
            }),
        }
    })
}

/// Threads for one derive: [`ARGON2_LANES`], or fewer when the system gives
/// this process fewer cores (affinity, a cgroup quota).
fn argon2_threads() -> usize {
    std::thread::available_parallelism()
        .map_or(1, std::num::NonZeroUsize::get)
        .min(ARGON2_LANES as usize)
}

/// The pool of `threads` one derive runs on. One that does not start is
/// tried once with a single thread; when that fails too, the derive fails
/// with the reason, and never waits.
fn argon2_pool(threads: usize) -> Result<rayon::ThreadPool> {
    let build = |threads: usize| {
        rayon::ThreadPoolBuilder::new()
            .num_threads(threads)
            .thread_name(|index| format!("upriv-argon2-{index}"))
            .build()
    };
    build(threads).or_else(|_| build(1)).map_err(|error| {
        UprivError::Io(std::io::Error::other(format!(
            "the Argon2id threads did not start: {error}"
        )))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 32 MiB and 1 pass: the cheapest derive, for the tests that only need one.
    const FAST: KdfCost = KdfCost::new(32, 1).unwrap();

    #[test]
    fn argon2_version_is_hardcoded_0x13() {
        assert_eq!(Version::V0x13 as u32, 0x13);
    }

    /// The tag of RFC 9106 §5.3, the Argon2id test vector.
    const RFC_9106_TAG: [u8; 32] = [
        0x0d, 0x64, 0x0d, 0xf5, 0x8d, 0x78, 0x76, 0x6c, 0x08, 0xc0, 0x37, 0xa3, 0x4a, 0x8b, 0x53,
        0xc9, 0xd0, 0x1e, 0xf0, 0x45, 0x2d, 0x75, 0xb6, 0x5e, 0xb5, 0x25, 0x20, 0xe9, 0x6b, 0x01,
        0xe6, 0x59,
    ];

    /// The key `pass-word-ok` and the salt `[7; 16]` derive at 32 MiB, 3 passes,
    /// and 4 lanes, as `argon2` 0.5.3 computed it one lane after another.
    const FOUR_LANE_KEY: [u8; 32] = [
        0xda, 0xf5, 0x6a, 0x2f, 0x24, 0xcd, 0xc0, 0x95, 0xff, 0xb4, 0xb3, 0x35, 0x78, 0xbf, 0xcf,
        0xd6, 0x1e, 0x28, 0x2d, 0xab, 0x7b, 0xa2, 0xcd, 0xef, 0xd8, 0x9d, 0x74, 0xf9, 0xb3, 0x16,
        0x2f, 0x44,
    ];

    /// RFC 9106 §5.3 through the crate as Upriv calls it, with memory the
    /// caller lends: 32 KiB, 3 passes, 4 lanes, and the secret and associated
    /// data the RFC lists.
    #[test]
    fn argon2id_gives_the_rfc_9106_tag() {
        let params = argon2::ParamsBuilder::new()
            .m_cost(32)
            .t_cost(3)
            .p_cost(4)
            .data(argon2::AssociatedData::new(&[0x04; 12]).unwrap())
            .output_len(KEK_LEN)
            .build()
            .unwrap();
        let mut memory = vec![Block::default(); params.block_count()];
        let mut tag = [0u8; KEK_LEN];
        Argon2::new_with_secret(&[0x03; 8], Algorithm::Argon2id, Version::V0x13, params)
            .unwrap()
            .hash_password_into_with_memory(&[0x01; 32], &[0x02; 16], &mut tag, &mut memory)
            .unwrap();
        assert_eq!(tag, RFC_9106_TAG);
    }

    /// The crate at 4 lanes gives the pinned key.
    #[test]
    fn argon2id_at_four_lanes_gives_the_pinned_key() {
        let params = Params::new(32 * 1024, 3, 4, Some(KEK_LEN)).unwrap();
        let mut memory = vec![Block::default(); params.block_count()];
        let mut key = [0u8; KEK_LEN];
        Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
            .hash_password_into_with_memory(b"pass-word-ok", &[7u8; 16], &mut key, &mut memory)
            .unwrap();
        assert_eq!(key, FOUR_LANE_KEY);
    }

    /// Upriv's own derive, on its pool with its parallel touch, gives the
    /// pinned key on one thread and on four.
    #[test]
    fn the_derive_gives_the_pinned_key_on_any_thread_count() {
        let cost = KdfCost::new(32, 3).unwrap();
        assert_eq!(
            derive_kek(b"pass-word-ok", &[7u8; 16], cost)
                .unwrap()
                .as_ref(),
            &FOUR_LANE_KEY
        );
        for threads in [1, 4] {
            let kek = derive_kek_with(b"pass-word-ok", &[7u8; 16], cost, None, threads).unwrap();
            assert_eq!(kek.as_ref(), &FOUR_LANE_KEY, "{threads} thread(s)");
        }
    }

    #[test]
    fn a_cost_takes_its_limits_and_refuses_beyond_them() {
        for (mib, passes) in [(32, 1), (8192, 64), (256, 8), (2402, 27)] {
            let cost = KdfCost::new(mib, passes).unwrap();
            assert_eq!((cost.memory_mib(), cost.passes()), (mib, passes));
        }
        for (mib, passes) in [(31, 8), (8193, 8), (256, 0), (256, 65)] {
            assert_eq!(
                KdfCost::new(mib, passes),
                None,
                "{mib} MiB, {passes} passes"
            );
        }
        assert_eq!(KdfCost::DEFAULT, KdfCost::new(256, 8).unwrap());
    }

    #[test]
    fn a_header_cost_needs_four_lanes_and_a_whole_mib() {
        assert_eq!(KdfCost::from_header(32 * 1024, 1, 4), KdfCost::new(32, 1));
        assert_eq!(
            KdfCost::from_header(8192 * 1024, 64, 4),
            KdfCost::new(8192, 64)
        );
        for lanes in [1, 2, 3, 5] {
            assert_eq!(
                KdfCost::from_header(256 * 1024, 8, lanes),
                None,
                "{lanes} lanes"
            );
        }
        assert_eq!(KdfCost::from_header(256 * 1024 + 512, 8, 4), None);
        assert_eq!(KdfCost::from_header(31 * 1024, 8, 4), None);
        assert_eq!(KdfCost::from_header(8193 * 1024, 8, 4), None);
        assert_eq!(KdfCost::from_header(256 * 1024, 0, 4), None);
        assert_eq!(KdfCost::from_header(256 * 1024, 65, 4), None);
    }

    #[test]
    fn a_cost_crosses_the_wire_as_its_two_numbers_and_refuses_one_out_of_range() {
        let cost = KdfCost::new(2402, 27).unwrap();
        let wire = serde_json::to_value(cost).unwrap();
        assert_eq!(wire, serde_json::json!({ "memoryMib": 2402, "passes": 27 }));
        assert_eq!(serde_json::from_value::<KdfCost>(wire).unwrap(), cost);
        for refused in [
            serde_json::json!({ "memoryMib": 31, "passes": 8 }),
            serde_json::json!({ "memoryMib": 256, "passes": 65 }),
            serde_json::json!({ "memoryMib": 256 }),
            serde_json::json!({ "memoryMib": 256, "passes": 8, "lanes": 4 }),
        ] {
            assert!(
                serde_json::from_value::<KdfCost>(refused.clone()).is_err(),
                "{refused}"
            );
        }
    }

    #[test]
    fn a_cost_is_weaker_with_less_of_either_number_and_stronger_with_more_of_one() {
        let base = KdfCost::new(256, 8).unwrap();
        let less_ram = KdfCost::new(128, 8).unwrap();
        let fewer_passes = KdfCost::new(256, 4).unwrap();
        let more_ram = KdfCost::new(512, 8).unwrap();
        let more_passes = KdfCost::new(256, 16).unwrap();
        let mixed = KdfCost::new(1024, 4).unwrap();
        assert!(less_ram.weaker_than(base) && !less_ram.stronger_than(base));
        assert!(fewer_passes.weaker_than(base) && !fewer_passes.stronger_than(base));
        assert!(more_ram.stronger_than(base) && !more_ram.weaker_than(base));
        assert!(more_passes.stronger_than(base) && !more_passes.weaker_than(base));
        assert!(mixed.weaker_than(base) && !mixed.stronger_than(base));
        assert!(!base.weaker_than(base) && !base.stronger_than(base));
    }

    #[test]
    fn derive_kek_rejects_empty_password() {
        let salt = [7u8; SALT_LEN];
        let err = derive_kek(b"", &salt, FAST).unwrap_err();
        assert!(matches!(err, UprivError::WrongPassword));
    }

    /// The first of these grows as much as NFC makes a text grow.
    #[test]
    fn a_normalized_password_fits_the_room_made_for_it() {
        for (text, normalized_len) in [("\u{1D160}", 12), ("\u{FB2C}", 6), ("e\u{0301}", 2)] {
            let password = text.repeat(40);
            let NormalizedPassword::Owned(bytes) = normalize_password(password.as_bytes()) else {
                panic!("{text:?} is not in NFC");
            };
            assert_eq!(bytes.len(), normalized_len * 40);
            assert_eq!(bytes.capacity(), password.len() * NFC_GROWTH_MAX);
        }
    }

    #[test]
    fn derive_kek_normalizes_nfc_and_nfd_identically_without_trim() {
        let salt = [9u8; SALT_LEN];
        let nfc = "caf\u{00e9}-p\u{00e3}o".as_bytes();
        let nfd = "cafe\u{0301}-pa\u{0303}o".as_bytes();
        assert_ne!(nfc, nfd);
        assert!(passwords_equal(nfc, nfd));
        let k1 = derive_kek(nfc, &salt, FAST).unwrap();
        let k2 = derive_kek(nfd, &salt, FAST).unwrap();
        assert_eq!(k1.as_slice(), k2.as_slice());

        // Leading/trailing whitespace is preserved (never trimmed).
        let spaced = " caf\u{00e9}-p\u{00e3}o ".as_bytes();
        assert!(!passwords_equal(nfc, spaced));
        let k3 = derive_kek(spaced, &salt, FAST).unwrap();
        assert_ne!(k1.as_slice(), k3.as_slice());
    }

    /// The memory and the margin are weighed against the free RAM before
    /// anything is reserved, and the refusal names both sizes.
    #[test]
    fn a_derive_that_does_not_fit_in_free_ram_names_both_sizes() {
        let needed = FAST.memory_bytes() + FREE_RAM_MARGIN;
        let short = Some(needed - 1);
        match derive_kek_with(b"pass-word-ok", &[7u8; SALT_LEN], FAST, short, 1) {
            Err(UprivError::InsufficientRam {
                needed: refused,
                available,
            }) => {
                assert_eq!(refused, needed);
                assert_eq!(available, short);
            }
            other => panic!("expected InsufficientRam, got {:?}", other.map(|_| ())),
        }
        assert!(derive_kek_with(b"pass-word-ok", &[7u8; SALT_LEN], FAST, Some(needed), 1).is_ok());
        assert!(derive_kek_with(b"pass-word-ok", &[7u8; SALT_LEN], FAST, None, 1).is_ok());
    }

    #[test]
    fn argon2_memory_maps_reserve_failure_to_none() {
        assert!(Argon2Memory::try_new(usize::MAX / Block::SIZE).is_none());
    }

    /// What a drop runs: every block of a finished derive goes back to zeros.
    #[test]
    fn argon2_memory_is_all_zeros_after_its_wipe() {
        let params = Params::new(FAST.memory_kib(), 1, ARGON2_LANES, Some(KEK_LEN)).unwrap();
        let argon2 = Argon2::new(Algorithm::Argon2id, Version::V0x13, params.clone());
        let mut memory = Argon2Memory::try_new(params.block_count()).unwrap();
        let mut kek = [0u8; KEK_LEN];
        argon2
            .hash_password_into_with_memory(
                b"pass-word-ok",
                &[7u8; SALT_LEN],
                &mut kek,
                memory.0.as_mut_slice(),
            )
            .unwrap();
        let zero = |block: &Block| block.as_ref().iter().all(|word| *word == 0);
        assert!(!memory.0.iter().all(zero), "the derive filled the memory");

        memory.wipe();
        assert_eq!(memory.0.len(), params.block_count());
        assert!(memory.0.iter().all(zero));
    }

    #[test]
    fn derive_kek_round_trips() {
        let salt = [7u8; SALT_LEN];
        let kek = derive_kek(b"pass-word-ok", &salt, FAST).expect("derive");
        let again = derive_kek(b"pass-word-ok", &salt, FAST).expect("again");
        assert_eq!(kek.as_ref(), again.as_ref());
    }
}
