//! Desktop paths have a portable spelling on disk. Only the owning device
//! may resolve a preference. Resolution alone does not establish ownership
//! of a file, a backup directory or an unlocked folder.

use crate::device::DeviceSystem;
use crate::error::{Result, UprivError};
use std::path::{Component, Path, PathBuf};

const MEDIA: [&str; 2] = ["/media", "/run/media"];

pub(crate) fn account_home() -> Option<PathBuf> {
    let key = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    std::env::var_os(key).map(PathBuf::from).filter(|p| {
        p.is_absolute()
            && p.parent().is_some()
            && p.to_str().is_some()
            && !p.components().any(|c| c == Component::ParentDir)
    })
}

#[cfg(target_os = "linux")]
fn account() -> Option<&'static str> {
    static NAME: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();
    NAME.get_or_init(|| {
        let mut buf = vec![0u8; 16384];
        let mut entry = std::mem::MaybeUninit::uninit();
        let mut result = std::ptr::null_mut();
        // SAFETY: getpwuid_r initializes entry on success. Its strings point
        // into buf, and we copy the name before that storage is released.
        unsafe {
            if libc::getpwuid_r(
                libc::geteuid(),
                entry.as_mut_ptr(),
                buf.as_mut_ptr().cast(),
                buf.len(),
                &mut result,
            ) != 0
                || result.is_null()
            {
                return None;
            }
            let name = entry.assume_init().pw_name;
            if name.is_null() {
                return None;
            }
            let name = std::ffi::CStr::from_ptr(name).to_str().ok()?;
            (!matches!(name, "" | "." | ".." | "~") && !name.contains('/')).then(|| name.to_owned())
        }
    })
    .as_deref()
}

#[cfg(not(target_os = "linux"))]
fn account() -> Option<&'static str> {
    None
}

/// A marker and its relative suffix. Reject a second root before joining.
pub fn marker(system: DeviceSystem, text: &str) -> Option<(&'static str, &str)> {
    if matches!(system, DeviceSystem::Android | DeviceSystem::Ios) {
        return None;
    }
    ["~", "/media/~", "/run/media/~"]
        .into_iter()
        .find_map(|base| {
            if base != "~" && system != DeviceSystem::Linux {
                return None;
            }
            let tail = text.strip_prefix(base)?;
            if tail.is_empty() {
                return Some((base, ""));
            }
            let tail = tail.strip_prefix('/').or_else(|| {
                if system == DeviceSystem::Windows {
                    tail.strip_prefix('\\')
                } else {
                    None
                }
            })?;
            Some((base, tail))
        })
}

pub(crate) fn safe_suffix(system: DeviceSystem, tail: &str) -> bool {
    let windows = system == DeviceSystem::Windows;
    !tail.starts_with('/')
        && !tail.contains('\0')
        && !(windows && (tail.starts_with('\\') || tail.contains(':')))
        && !tail
            .split(|c| c == '/' || (windows && c == '\\'))
            .any(|s| s == ".." || s == ".")
}

fn expand(text: &str, home: Option<&Path>, user: Option<&str>) -> Option<String> {
    let system = DeviceSystem::current();
    let Some((base, tail)) = marker(system, text) else {
        return Some(text.to_owned());
    };
    if !safe_suffix(system, tail) {
        return None;
    }
    let mut root = if base == "~" {
        home?.to_owned()
    } else {
        Path::new(base).parent()?.join(user?)
    };
    if !tail.is_empty() {
        root.push(tail)
    }
    root.to_str().map(str::to_owned)
}

pub fn expand_here(text: &str) -> Option<String> {
    expand(text, account_home().as_deref(), account())
}

fn compress(text: &str, home: Option<&Path>, user: Option<&str>) -> Option<String> {
    let system = DeviceSystem::current();
    if matches!(system, DeviceSystem::Ios | DeviceSystem::Android) || super::is_content_uri(text) {
        return Some(text.to_owned());
    }
    if let Some((_, tail)) = marker(system, text) {
        return safe_suffix(system, tail).then(|| text.to_owned());
    }
    let path = Path::new(text);
    if !path.is_absolute() {
        return Some(text.to_owned());
    }
    let home = home?;
    if path.components().any(|c| c == Component::ParentDir) {
        return None;
    }
    if let Ok(rest) = path.strip_prefix(home) {
        return Path::new("~")
            .join(rest)
            .to_str()
            .map(|s| s.trim_end_matches(std::path::MAIN_SEPARATOR).to_owned());
    }
    if matches!(system, DeviceSystem::Macos | DeviceSystem::Windows) {
        let fold = |s: &str| {
            if cfg!(windows) {
                s.replace('/', "\\").to_lowercase()
            } else {
                s.to_lowercase()
            }
        };
        if Path::new(&fold(text)).starts_with(fold(home.to_str()?)) {
            return None;
        }
    }
    if system == DeviceSystem::Linux {
        for base in MEDIA {
            if let Ok(rest) = path.strip_prefix(base) {
                if rest.as_os_str().is_empty() {
                    break;
                }
                if let Ok(tail) = rest.strip_prefix(user?) {
                    return Path::new(base)
                        .join("~")
                        .join(tail)
                        .to_str()
                        .map(|s| s.trim_end_matches('/').to_owned());
                }
            }
        }
    }
    Some(text.to_owned())
}

pub fn stored_here(text: &str) -> Result<String> {
    compress(text, account_home().as_deref(), account()).ok_or(UprivError::AccountFolderUnknown)
}

/// The path a row typed as `text` on this device has once it is saved and
/// read again.
pub(crate) fn as_saved_here(text: &str) -> Option<String> {
    let typed = expand_here(text.trim())?;
    expand_here(&stored_here(&typed).ok()?)
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    #[test]
    fn paths_round_trip_only_under_the_account_roots() {
        let home = Some(Path::new("/home/ann"));
        for (raw, stored) in [
            ("/home/ann", "~"),
            ("/home/ann/Docs", "~/Docs"),
            ("/home/anna", "/home/anna"),
            ("/media/ann", "/media/~"),
            ("/run/media/ann/X", "/run/media/~/X"),
            ("/media/bob/X", "/media/bob/X"),
        ] {
            assert_eq!(compress(raw, home, Some("ann")).as_deref(), Some(stored));
            assert_eq!(expand(stored, home, Some("ann")).as_deref(), Some(raw));
        }
        assert_eq!(compress("/home/ann", None, None), None);
        assert_eq!(expand("~/../a", home, None), None);
        assert_eq!(expand("/media/~/X", home, None), None);
        assert_eq!(expand("~/Docs", None, None), None);
    }
}
