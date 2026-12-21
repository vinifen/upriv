//! Process memory hardening and page-locked storage for cryptographic keys.
//!
//! - [`harden_process_memory`] disables OS core dumps and blocks same-user
//!   process tracing (`PR_SET_DUMPABLE` / `RLIMIT_CORE` on Linux,
//!   `RLIMIT_CORE` / `PT_DENY_ATTACH` on macOS, error-reporting dialogs on
//!   Windows). Call once at daemon startup.
//! - [`LockedPage`] places a secret `T: Zeroize` inside its own dedicated OS
//!   page (`mmap` on Unix, `VirtualAlloc` on Windows), locks that page in RAM
//!   (`mlock` / `VirtualLock`) so the kernel does not swap keys to disk, marks
//!   it `MADV_DONTDUMP` on Linux, and zeroizes before unlocking and unmapping
//!   on `Drop`.
//!
//! Page locking is best-effort: if an unprivileged container sets
//! `RLIMIT_MEMLOCK = 0`, the allocation still succeeds and is still zeroized
//! on `Drop` so vault unlock never breaks on constrained hosts.

use std::fmt;
use std::ops::{Deref, DerefMut};
use std::ptr::{self, NonNull};

use zeroize::Zeroize;

// One diagnostic per protection per process, even if every key allocation fails.
// Only fixed labels go to stderr. Logging must work before app initialization.
macro_rules! protection_failed {
    ($name:literal) => {{
        use std::io::Write;
        static ONCE: std::sync::Once = std::sync::Once::new();
        ONCE.call_once(|| {
            let _ = writeln!(
                std::io::stderr(),
                "upriv-core: memory_protection_unavailable {}",
                $name
            );
        });
    }};
}

/// Best-effort process memory hardening for long-running vault processes
/// (`upriv-daemon`): disable core dumps and block non-root debugger attach.
pub fn harden_process_memory() {
    #[cfg(unix)]
    unsafe {
        let zero = libc::rlimit {
            rlim_cur: 0,
            rlim_max: 0,
        };
        if libc::setrlimit(libc::RLIMIT_CORE, &zero) != 0 {
            protection_failed!("setrlimit");
        }
    }

    #[cfg(target_os = "linux")]
    unsafe {
        if libc::prctl(libc::PR_SET_DUMPABLE, 0, 0, 0, 0) != 0 {
            protection_failed!("prctl");
        }
    }

    #[cfg(all(target_os = "macos", not(debug_assertions)))]
    unsafe {
        if libc::ptrace(libc::PT_DENY_ATTACH, 0, ptr::null_mut(), 0) != 0 {
            protection_failed!("ptrace");
        }
    }

    #[cfg(windows)]
    unsafe {
        #[link(name = "kernel32")]
        extern "system" {
            fn SetErrorMode(u_mode: u32) -> u32;
        }
        const SEM_FAILCRITICALERRORS: u32 = 0x0001;
        const SEM_NOGPFAULTERRORBOX: u32 = 0x0002;
        let _ = SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX);
    }
}

/// A secret value `T` stored in a dedicated, page-locked OS memory region
/// (falling back to a zeroized heap box only if OS virtual allocation fails).
///
/// Using a dedicated page per key structure prevents `munlock` on one secret
/// from inadvertently unlocking an unrelated secret sharing the same allocator
/// page.
pub struct LockedPage<T: Zeroize> {
    backing: Backing<T>,
}

enum Backing<T: Zeroize> {
    #[cfg(any(unix, windows))]
    Mapped {
        ptr: NonNull<T>,
        map_len: usize,
        locked: bool,
    },
    Heap(Box<T>),
}

// SAFETY: `LockedPage<T>` owns its allocation exclusively, just like `Box<T>`.
unsafe impl<T: Zeroize + Send> Send for LockedPage<T> {}
unsafe impl<T: Zeroize + Sync> Sync for LockedPage<T> {}

#[cfg(unix)]
fn os_page_size() -> usize {
    // SAFETY: `sysconf(_SC_PAGESIZE)` has no preconditions.
    let size = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
    if size > 0 {
        size as usize
    } else {
        4096
    }
}

#[cfg(windows)]
fn os_page_size() -> usize {
    #[repr(C)]
    struct SystemInfo {
        oem_id: u32,
        page_size: u32,
        min_app_addr: *mut core::ffi::c_void,
        max_app_addr: *mut core::ffi::c_void,
        active_proc_mask: usize,
        num_processors: u32,
        processor_type: u32,
        alloc_granularity: u32,
        processor_level: u16,
        processor_revision: u16,
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GetSystemInfo(info: *mut SystemInfo);
    }
    let mut info = std::mem::MaybeUninit::<SystemInfo>::zeroed();
    // SAFETY: `info` is a valid writable `SystemInfo` struct.
    unsafe {
        GetSystemInfo(info.as_mut_ptr());
        let page = info.assume_init().page_size as usize;
        if page > 0 {
            page
        } else {
            4096
        }
    }
}

#[cfg(any(unix, windows))]
fn map_length_for<T>() -> Option<usize> {
    let size = std::mem::size_of::<T>();
    if size == 0 {
        return None;
    }
    let page = os_page_size();
    if std::mem::align_of::<T>() > page {
        return None;
    }
    let pages = size.div_ceil(page);
    pages.checked_mul(page)
}

/// Move `value` into the page-aligned target `dst` and wipe the caller's stack
/// copy without invoking `Drop` on the stack slot or following any inner pointers.
///
/// # Safety
/// `dst` must be non-null, aligned for `T`, and valid for writing `size_of::<T>()` bytes.
#[cfg(any(unix, windows))]
unsafe fn move_and_wipe_stack<T>(value: T, dst: *mut T) {
    let mut slot = std::mem::MaybeUninit::new(value);
    ptr::copy_nonoverlapping(slot.as_ptr(), dst, 1);
    let bytes = slot.as_mut_ptr().cast::<u8>();
    for offset in 0..std::mem::size_of::<T>() {
        ptr::write_volatile(bytes.add(offset), 0);
    }
    std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
}

#[cfg(unix)]
fn try_alloc_mapped<T: Zeroize>(value: T) -> Result<Backing<T>, T> {
    let Some(map_len) = map_length_for::<T>() else {
        return Err(value);
    };
    // SAFETY: Anonymous private read/write mapping of `map_len` bytes.
    let raw = unsafe {
        libc::mmap(
            ptr::null_mut(),
            map_len,
            libc::PROT_READ | libc::PROT_WRITE,
            libc::MAP_PRIVATE | libc::MAP_ANONYMOUS,
            -1,
            0,
        )
    };
    if raw == libc::MAP_FAILED || raw.is_null() {
        return Err(value);
    }
    // Best-effort: prevent swapping and exclude from Linux core dumps.
    let locked = unsafe { libc::mlock(raw, map_len) == 0 };
    #[cfg(target_os = "linux")]
    unsafe {
        if libc::madvise(raw, map_len, libc::MADV_DONTDUMP) != 0 {
            protection_failed!("madvise");
        }
    }
    let typed = raw.cast::<T>();
    // SAFETY: `raw` is page-aligned (>= align_of::<T>()), writable, and >= size_of::<T>().
    unsafe {
        move_and_wipe_stack(value, typed);
    }
    Ok(Backing::Mapped {
        ptr: unsafe { NonNull::new_unchecked(typed) },
        map_len,
        locked,
    })
}

#[cfg(windows)]
fn try_alloc_mapped<T: Zeroize>(value: T) -> Result<Backing<T>, T> {
    #[link(name = "kernel32")]
    extern "system" {
        fn VirtualAlloc(
            addr: *mut core::ffi::c_void,
            size: usize,
            alloc_type: u32,
            protect: u32,
        ) -> *mut core::ffi::c_void;
        fn VirtualLock(addr: *mut core::ffi::c_void, size: usize) -> i32;
    }
    const MEM_COMMIT: u32 = 0x1000;
    const MEM_RESERVE: u32 = 0x2000;
    const PAGE_READWRITE: u32 = 0x04;

    let Some(map_len) = map_length_for::<T>() else {
        return Err(value);
    };
    // SAFETY: Private read/write virtual allocation of `map_len` bytes.
    let raw = unsafe {
        VirtualAlloc(
            ptr::null_mut(),
            map_len,
            MEM_COMMIT | MEM_RESERVE,
            PAGE_READWRITE,
        )
    };
    if raw.is_null() {
        return Err(value);
    }
    let locked = unsafe { VirtualLock(raw, map_len) != 0 };
    let typed = raw.cast::<T>();
    // SAFETY: `raw` is page-aligned (>= align_of::<T>()), writable, and >= size_of::<T>().
    unsafe {
        move_and_wipe_stack(value, typed);
    }
    Ok(Backing::Mapped {
        ptr: unsafe { NonNull::new_unchecked(typed) },
        map_len,
        locked,
    })
}

#[cfg(not(any(unix, windows)))]
fn try_alloc_mapped<T: Zeroize>(value: T) -> Result<Backing<T>, T> {
    Err(value)
}

impl<T: Zeroize> LockedPage<T> {
    /// Move `value` into a dedicated locked page (wiping the stack copy).
    pub fn new(value: T) -> Self {
        let backing = match try_alloc_mapped(value) {
            Ok(mapped) => mapped,
            Err(fallback) => Backing::Heap(Box::new(fallback)),
        };
        let page = Self { backing };
        if !page.is_locked() {
            protection_failed!("key_page_lock");
        }
        page
    }

    /// True when the backing OS page is actively pinned in RAM (`mlock` / `VirtualLock`).
    fn is_locked(&self) -> bool {
        match &self.backing {
            #[cfg(any(unix, windows))]
            Backing::Mapped { locked, .. } => *locked,
            Backing::Heap(_) => false,
        }
    }
}

impl<T: Zeroize> Deref for LockedPage<T> {
    type Target = T;

    fn deref(&self) -> &Self::Target {
        match &self.backing {
            #[cfg(any(unix, windows))]
            Backing::Mapped { ptr, .. } => unsafe { ptr.as_ref() },
            Backing::Heap(boxed) => boxed,
        }
    }
}

impl<T: Zeroize> DerefMut for LockedPage<T> {
    fn deref_mut(&mut self) -> &mut Self::Target {
        match &mut self.backing {
            #[cfg(any(unix, windows))]
            Backing::Mapped { ptr, .. } => unsafe { ptr.as_mut() },
            Backing::Heap(boxed) => boxed,
        }
    }
}

impl<T: Zeroize> AsRef<T> for LockedPage<T> {
    fn as_ref(&self) -> &T {
        self
    }
}

impl<T: Zeroize> AsMut<T> for LockedPage<T> {
    fn as_mut(&mut self) -> &mut T {
        self
    }
}

impl<T: Zeroize + Clone> Clone for LockedPage<T> {
    fn clone(&self) -> Self {
        Self::new((**self).clone())
    }
}

impl<T: Zeroize> fmt::Debug for LockedPage<T> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("LockedPage([REDACTED])")
    }
}

impl<T: Zeroize + PartialEq> PartialEq for LockedPage<T> {
    fn eq(&self, other: &Self) -> bool {
        **self == **other
    }
}

impl<T: Zeroize + Eq> Eq for LockedPage<T> {}

impl<T: Zeroize> Drop for LockedPage<T> {
    fn drop(&mut self) {
        match &mut self.backing {
            #[cfg(unix)]
            Backing::Mapped {
                ptr,
                map_len,
                locked,
            } => {
                // SAFETY: `ptr` owns a valid initialized `T` inside a mapping of `*map_len` bytes.
                unsafe {
                    ptr.as_mut().zeroize();
                    ptr::drop_in_place(ptr.as_ptr());
                    let raw = ptr.as_ptr().cast::<libc::c_void>();
                    if *locked {
                        let _ = libc::munlock(raw, *map_len);
                    }
                    let _ = libc::munmap(raw, *map_len);
                }
            }
            #[cfg(windows)]
            Backing::Mapped {
                ptr,
                map_len,
                locked,
            } => {
                #[link(name = "kernel32")]
                extern "system" {
                    fn VirtualUnlock(addr: *mut core::ffi::c_void, size: usize) -> i32;
                    fn VirtualFree(
                        addr: *mut core::ffi::c_void,
                        size: usize,
                        free_type: u32,
                    ) -> i32;
                }
                const MEM_RELEASE: u32 = 0x8000;
                // SAFETY: `ptr` owns a valid initialized `T` inside a mapping of `*map_len` bytes.
                unsafe {
                    ptr.as_mut().zeroize();
                    ptr::drop_in_place(ptr.as_ptr());
                    let raw = ptr.as_ptr().cast::<core::ffi::c_void>();
                    if *locked {
                        let _ = VirtualUnlock(raw, *map_len);
                    }
                    let _ = VirtualFree(raw, 0, MEM_RELEASE);
                }
            }
            Backing::Heap(boxed) => {
                boxed.zeroize();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn locked_page_stores_clones_and_redacts_debug() {
        let mut page = LockedPage::new([0x5au8; 32]);
        assert_eq!(&*page, &[0x5au8; 32]);
        assert_eq!(format!("{page:?}"), "LockedPage([REDACTED])");

        page[0] = 0xa5;
        let cloned = page.clone();
        assert_eq!(*cloned, *page);
        assert_ne!(
            (&*page as *const [u8; 32]) as usize,
            (&*cloned as *const [u8; 32]) as usize,
            "clone must own its own dedicated page"
        );
        // On typical Linux/macOS/Windows dev hosts `mlock`/`VirtualLock` succeeds,
        // though we do not assert `is_locked()` unconditionally because CI
        // containers may set `RLIMIT_MEMLOCK = 0`.
        let _ = page.is_locked();
    }
}
