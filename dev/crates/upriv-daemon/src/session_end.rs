//! The end of the session this process runs in: a shutdown, a restart, or a
//! log-off. The system asks the app and this process to end together, and only
//! the app knows the order: it closes the vaults through this process, then
//! ends its stdin. Dying first would lose what an open vault had not saved
//! yet and leave a plain-text folder's files behind.

use std::sync::atomic::{AtomicBool, Ordering};

static BEGAN: AtomicBool = AtomicBool::new(false);

/// The system asked this process to end.
pub fn began() -> bool {
    BEGAN.load(Ordering::Relaxed)
}

/// Keep this process running when the system ends the session, until the app
/// lets go of it. Call before any other thread starts.
#[cfg(unix)]
pub fn outlive_the_app() {
    extern "C" fn note(_signal: libc::c_int) {
        BEGAN.store(true, Ordering::Relaxed);
    }
    let note = note as extern "C" fn(libc::c_int) as libc::sighandler_t;
    // SAFETY: the handler only stores to an atomic. A terminal's Ctrl+C
    // reaches the app too, which quits as from its window.
    unsafe {
        libc::signal(libc::SIGTERM, note);
        libc::signal(libc::SIGHUP, note);
        libc::signal(libc::SIGINT, libc::SIG_IGN);
    }
}

/// Windows ends processes from the highest shutdown level down, and the app
/// keeps the default one (`0x280`): the lowest an application may take puts
/// this process after it.
#[cfg(windows)]
pub fn outlive_the_app() {
    #[link(name = "kernel32")]
    extern "system" {
        fn SetProcessShutdownParameters(level: u32, flags: u32) -> i32;
    }
    const LAST_FOR_APPLICATIONS: u32 = 0x100;
    // SAFETY: plain values. A refusal leaves the default order.
    unsafe { SetProcessShutdownParameters(LAST_FOR_APPLICATIONS, 0) };
}
