//! The desktop's clipboard bridge (upriv-core `clipboard`): sensitive copies
//! made in a vault's file manager or from a password field go on the system
//! clipboard with the system's sensitive mark, and core clears them on timer
//! expiry, vault close, or desktop shutdown while still in place.
//!
//! - Windows (`clipboard-win`): the text, then the formats that keep it out
//!   of clipboard monitors, the clipboard history (Win+V), and the cloud
//!   clipboard, and a format of Upriv's own holding a random id, which tells
//!   this copy from any other at the close.
//! - Linux (`arboard`): the text with `x-kde-passwordManagerHint`, which
//!   clipboard managers leave out of their history, through Wayland's
//!   data-control where the compositor has it and X11 otherwise. The
//!   clipboard holds nothing else, so the mark is a keyed hash of the text,
//!   and the close reads the clipboard to compare it, through a handle that
//!   never holds up a copy.
//! - Elsewhere: no bridge, and the app copies on its own, unmarked.

/// Register this system's bridge with core, when it has one.
pub fn install() {
    #[cfg(any(windows, target_os = "linux"))]
    upriv_core::clipboard::set_bridge(platform::bridge());
}

/// Whether `held`, the data of Upriv's copy-id format, is the id `mark`.
/// Windows may hand data back longer than it was set, filled with zeros.
#[cfg(any(windows, test))]
fn is_copy_id(held: &[u8], mark: &[u8]) -> bool {
    held.strip_prefix(mark)
        .is_some_and(|rest| rest.iter().all(|&byte| byte == 0))
}

#[cfg(windows)]
mod platform {
    use std::io;
    use std::sync::Arc;

    use clipboard_win::{raw, register_format, Clipboard, ErrorCode};
    use upriv_core::clipboard::{ClipMark, ClipboardBridge};

    /// Another app may hold the clipboard for a moment: tries to open it.
    const OPEN_ATTEMPTS: usize = 10;
    /// The formats that keep a copy out of clipboard monitors, the clipboard
    /// history, and the cloud clipboard, each holding a DWORD 0.
    const EXCLUSIONS: [&str; 3] = [
        "ExcludeClipboardContentFromMonitorProcessing",
        "CanIncludeInClipboardHistory",
        "CanUploadToCloudClipboard",
    ];
    const EXCLUSION_DATA: [u8; 4] = 0u32.to_ne_bytes();
    /// Upriv's own format beside its copy: the id of that copy.
    const COPY_ID: &str = "Upriv.CopyId";

    struct SystemClipboard;

    /// The bridge [`super::install`] registers.
    pub fn bridge() -> Arc<dyn ClipboardBridge> {
        Arc::new(SystemClipboard)
    }

    fn system(error: ErrorCode) -> io::Error {
        io::Error::other(error.to_string())
    }

    fn format(name: &str) -> io::Result<u32> {
        register_format(name)
            .map(|format| format.get())
            .ok_or_else(|| io::Error::other("a clipboard format was refused"))
    }

    fn write_marked(text: &str, mark: &ClipMark) -> io::Result<()> {
        raw::set_string(text).map_err(system)?;
        for name in EXCLUSIONS {
            raw::set_without_clear(format(name)?, &EXCLUSION_DATA).map_err(system)?;
        }
        raw::set_without_clear(format(COPY_ID)?, mark.as_bytes()).map_err(system)
    }

    impl ClipboardBridge for SystemClipboard {
        fn write_sensitive(&self, text: &str) -> io::Result<ClipMark> {
            let mark = ClipMark::random();
            // The clipboard stays open, and locked to others, until `_open` drops.
            let _open = Clipboard::new_attempts(OPEN_ATTEMPTS).map_err(system)?;
            if let Err(error) = write_marked(text, &mark) {
                // Never leave the text there without its marks.
                let _ = raw::empty();
                return Err(error);
            }
            Ok(mark)
        }

        fn clear_if_current(&self, mark: &ClipMark) -> io::Result<bool> {
            let _open = Clipboard::new_attempts(OPEN_ATTEMPTS).map_err(system)?;
            let id = format(COPY_ID)?;
            if !raw::is_format_avail(id) {
                return Ok(false);
            }
            let mut held = Vec::new();
            raw::get_vec(id, &mut held).map_err(system)?;
            if !super::is_copy_id(&held, mark.as_bytes()) {
                return Ok(false);
            }
            raw::empty().map_err(system)?;
            Ok(true)
        }
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use std::io;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{Arc, Mutex, PoisonError};

    use arboard::{Clipboard, SetExtLinux};
    use upriv_core::clipboard::{ClipMark, ClipboardBridge};
    use zeroize::Zeroizing;

    #[derive(Default)]
    struct SystemClipboard {
        /// The clipboard that writes Upriv's copies, made at the first copy
        /// and kept for the run: on X11 its thread serves a copy to the apps
        /// that paste it, and the copy goes with the daemon. Made at the first
        /// copy, so a daemon with no display starts as any other.
        serving: Mutex<Option<Clipboard>>,
        /// Incremented under `serving` on every write so an in-flight clear
        /// never wipes a fresher copy made while `get_text()` was running.
        write_seq: AtomicU64,
    }

    /// The bridge [`super::install`] registers.
    pub fn bridge() -> Arc<dyn ClipboardBridge> {
        Arc::new(SystemClipboard::default())
    }

    /// A handle on the session's clipboard. One that cannot be made says no
    /// clipboard is reachable here.
    fn reach() -> io::Result<Clipboard> {
        Clipboard::new().map_err(|error| io::Error::new(io::ErrorKind::Unsupported, error))
    }

    impl ClipboardBridge for SystemClipboard {
        fn write_sensitive(&self, text: &str) -> io::Result<ClipMark> {
            let mut serving = self.serving.lock().unwrap_or_else(PoisonError::into_inner);
            let clipboard = match serving.take() {
                Some(clipboard) => clipboard,
                None => reach()?,
            };
            serving
                .insert(clipboard)
                .set()
                .exclude_from_history()
                .text(text.to_owned())
                .map_err(io::Error::other)?;
            self.write_seq.fetch_add(1, Ordering::Release);
            Ok(ClipMark::of_text(text))
        }

        /// Reads through a handle of its own, never the serving one: the read
        /// waits on whichever app holds the clipboard now (through Wayland's
        /// data-control with no time limit), and must never hold up a copy.
        /// On X11 the handle shares the serving one's connection, and letting
        /// it go leaves that one serving.
        fn clear_if_current(&self, mark: &ClipMark) -> io::Result<bool> {
            let seq = self.write_seq.load(Ordering::Acquire);
            let mut clipboard = reach()?;
            let current = match clipboard.get_text() {
                Ok(text) => Zeroizing::new(text),
                Err(arboard::Error::ContentNotAvailable) => return Ok(false),
                Err(error) => return Err(io::Error::other(error)),
            };
            if ClipMark::of_text(&current) != *mark {
                return Ok(false);
            }
            let _serving = self.serving.lock().unwrap_or_else(PoisonError::into_inner);
            if self.write_seq.load(Ordering::Acquire) != seq {
                return Ok(false);
            }
            clipboard.clear().map_err(io::Error::other)?;
            Ok(true)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::is_copy_id;

    #[test]
    fn a_copy_id_matches_with_or_without_the_zeros_windows_adds() {
        let id = [7u8; 16];
        assert!(is_copy_id(&id, &id));
        let mut padded = id.to_vec();
        padded.extend([0u8; 16]);
        assert!(is_copy_id(&padded, &id));
        padded.push(1);
        assert!(!is_copy_id(&padded, &id));
        assert!(!is_copy_id(&id[..15], &id));
        assert!(!is_copy_id(&[9u8; 16], &id));
    }
}
