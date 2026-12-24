//! Read / list / delete helpers for `.upriv/logs/` (UI via RPC).
//!
//! Lists **every** `*.log` in the directory. The writer only appends to a
//! canonical `current-{seq}-{stamp}.log`; odd filenames still appear here.

use crate::host_fs::HostFsQuery;
use crate::host_fs::{self as fs, File};
use std::io::{self, BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::SystemTime;
use std::{collections::HashMap, time::UNIX_EPOCH};

use serde::Serialize;

use super::names::{parse_archived_log_name, parse_current_log_name};
use crate::error::{Result as CoreResult, UprivError};
use crate::time::utc_ymdhms;

/// Soft cap for `log_get` body (bytes). Larger files return an error.
pub const MAX_LOG_GET_BYTES: u64 = 2 * 1024 * 1024;

/// Skip exact line counting above this size (list sets `line_count_exact = false`).
pub const MAX_LINE_COUNT_SCAN_BYTES: u64 = 512 * 1024;

#[derive(Clone)]
struct LineCountCacheEntry {
    mtime: SystemTime,
    size: u64,
    line_count: u32,
}

static LINE_COUNT_CACHE: OnceLock<Mutex<HashMap<PathBuf, LineCountCacheEntry>>> = OnceLock::new();

/// Metadata for one file under `.upriv/logs/` (wire camelCase via serde rename).
///
/// Contract fixture (shared with TS `parseAppLogFile`):
/// `dev/apps/shared/src/domain/logs/tests/log-file-info.wire.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogFileInfo {
    pub filename: String,
    pub seq: u32,
    pub is_current: bool,
    /// ISO-8601 UTC — from filename stamp when canonical, else file mtime.
    pub created_at: String,
    pub size_bytes: u64,
    pub line_count: u32,
    /// `false` when the file was too large to scan — `line_count` is not authoritative.
    pub line_count_exact: bool,
    /// Empty for list responses; filled by [`read_log_file`].
    pub content: String,
}

/// List every `*.log` under `logs_dir` (missing dir → empty list).
pub fn list_log_files(logs_dir: &Path) -> io::Result<Vec<LogFileInfo>> {
    if !logs_dir.host_is_dir() {
        return Ok(Vec::new());
    }

    let mut files = Vec::new();
    for entry in fs::read_dir(logs_dir)? {
        let entry = entry?;
        let path = entry.path();
        if !path.host_is_file() {
            continue;
        }
        let Some(filename) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !filename.ends_with(".log") {
            continue;
        }
        files.push(describe_log_file(&path, filename)?);
    }
    Ok(files)
}

/// Read one log file. `filename` must be a basename (no path separators).
pub fn read_log_file(logs_dir: &Path, filename: &str) -> CoreResult<Option<LogFileInfo>> {
    let Some(path) = safe_log_path(logs_dir, filename) else {
        return Ok(None);
    };
    if !path.host_is_file() {
        return Ok(None);
    }
    let meta = fs::metadata(&path)?;
    if meta.len() > MAX_LOG_GET_BYTES {
        return Err(UprivError::LogFileTooLarge {
            path,
            size: meta.len(),
            max: MAX_LOG_GET_BYTES,
        });
    }
    let mut info = describe_log_file(&path, filename)?;
    let bytes = fs::read(&path)?;
    info.content = String::from_utf8_lossy(&bytes).into_owned();
    Ok(Some(info))
}

/// Delete log files by basename. Missing files are ignored (idempotent).
///
/// Returns [`io::ErrorKind::InvalidInput`] if any name fails [`safe_log_path`].
/// All names are validated **before** any delete (no partial success on mixed input).
///
/// Call [`super::Logger::release_active_named`] first when deleting the live
/// `current-*` so the writer does not keep writing to an unlinked inode.
pub fn delete_log_files(logs_dir: &Path, filenames: &[String]) -> io::Result<()> {
    let mut paths: Vec<PathBuf> = Vec::with_capacity(filenames.len());
    let mut invalid: Vec<&str> = Vec::new();
    for filename in filenames {
        match safe_log_path(logs_dir, filename) {
            Some(path) => paths.push(path),
            None => invalid.push(filename.as_str()),
        }
    }
    if !invalid.is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("invalid log filename(s): {}", invalid.join(", ")),
        ));
    }
    for path in paths {
        match fs::remove_file(&path) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

fn describe_log_file(path: &Path, filename: &str) -> io::Result<LogFileInfo> {
    let meta = fs::metadata(path)?;
    let size_bytes = meta.len();
    let (line_count, line_count_exact) = if size_bytes > MAX_LINE_COUNT_SCAN_BYTES {
        (0, false)
    } else {
        (count_lines_cached_with_meta(path, &meta).unwrap_or(0), true)
    };

    let (seq, is_current, created_at) = if let Some((seq, stamp)) = parse_current_log_name(filename)
    {
        (
            seq,
            true,
            stamp_to_iso(stamp).unwrap_or_else(|| mtime_iso(&meta)),
        )
    } else if let Some((seq, stamp)) = parse_archived_log_name(filename) {
        (
            seq,
            false,
            stamp_to_iso(stamp).unwrap_or_else(|| mtime_iso(&meta)),
        )
    } else {
        (0, false, mtime_iso(&meta))
    };

    Ok(LogFileInfo {
        filename: filename.to_string(),
        seq,
        is_current,
        created_at,
        size_bytes,
        line_count,
        line_count_exact,
        content: String::new(),
    })
}

fn stamp_to_iso(stamp: &str) -> Option<String> {
    if stamp.len() != 14 {
        return None;
    }
    let (y, rest) = stamp.split_at(4);
    let (mo, rest) = rest.split_at(2);
    let (d, rest) = rest.split_at(2);
    let (h, rest) = rest.split_at(2);
    let (mi, s) = rest.split_at(2);
    Some(format!("{y}-{mo}-{d}T{h}:{mi}:{s}.000Z"))
}

fn mtime_iso(meta: &fs::Metadata) -> String {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
        .map(|d| {
            let (y, mo, day, h, mi, s) = utc_ymdhms(d.as_secs());
            format!(
                "{y:04}-{mo:02}-{day:02}T{h:02}:{mi:02}:{s:02}.{ms:03}Z",
                ms = d.subsec_millis()
            )
        })
        .unwrap_or_else(|| "1970-01-01T00:00:00.000Z".to_string())
}

/// The lines `path` holds, counted by their ends: bytes a disk problem left
/// that are no text never stop the log. A last line cut short counts too.
pub(super) fn count_lines(path: &Path) -> io::Result<u32> {
    let mut reader = BufReader::new(File::open(path)?);
    let mut count = 0_u32;
    let mut last = b'\n';
    loop {
        let bytes = reader.fill_buf()?;
        let Some(end) = bytes.last() else {
            break;
        };
        last = *end;
        let ends = bytes.iter().filter(|byte| **byte == b'\n').count();
        count = count.saturating_add(u32::try_from(ends).unwrap_or(u32::MAX));
        let read = bytes.len();
        reader.consume(read);
    }
    Ok(count.saturating_add(u32::from(last != b'\n')))
}

fn cache_mtime(meta: &fs::Metadata) -> SystemTime {
    meta.modified().unwrap_or(UNIX_EPOCH)
}

fn count_lines_cached_with_meta(path: &Path, meta: &fs::Metadata) -> io::Result<u32> {
    let mtime = cache_mtime(meta);
    let size = meta.len();
    let cache = LINE_COUNT_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    {
        let guard = cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(entry) = guard.get(path) {
            if entry.size == size && entry.mtime == mtime {
                return Ok(entry.line_count);
            }
        }
    }
    let line_count = count_lines(path)?;
    let mut guard = cache
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.insert(
        path.to_path_buf(),
        LineCountCacheEntry {
            mtime,
            size,
            line_count,
        },
    );
    Ok(line_count)
}

pub(crate) fn count_lines_cached(path: &Path) -> io::Result<u32> {
    let meta = fs::metadata(path)?;
    count_lines_cached_with_meta(path, &meta)
}

/// Reject path traversal — basename only, must stay under `logs_dir`.
pub(crate) fn safe_log_path(logs_dir: &Path, filename: &str) -> Option<PathBuf> {
    if filename.is_empty()
        || filename.contains('/')
        || filename.contains('\\')
        || filename.contains('\0')
        || filename == "."
        || filename == ".."
    {
        return None;
    }
    // Reject `..` as a path *component* only (not the substring in `foo..bar.log`).
    if filename.split(['/', '\\']).any(|part| part == "..") {
        return None;
    }
    if !filename.ends_with(".log") {
        return None;
    }
    let path = logs_dir.join(filename);
    let parent = path.parent()?;
    if parent != logs_dir {
        return None;
    }
    Some(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host_fs::HostFsQuery;
    use tempfile::TempDir;

    fn temp_dir() -> TempDir {
        tempfile::tempdir().expect("tempdir")
    }

    #[test]
    fn lists_canonical_and_odd_files() {
        let dir = temp_dir();
        fs::write(
            dir.path().join("current-000001-20260101120000.log"),
            "0001 a\n",
        )
        .unwrap();
        fs::write(dir.path().join("000002-20260102120000.log"), "0001 b\n").unwrap();
        fs::write(dir.path().join("weird-name.log"), "x\n").unwrap();
        fs::write(dir.path().join("notes.txt"), "nope").unwrap();

        let files = list_log_files(dir.path()).expect("list");
        assert_eq!(files.len(), 3);
        let weird = files
            .iter()
            .find(|f| f.filename == "weird-name.log")
            .unwrap();
        assert_eq!(weird.seq, 0);
        assert!(!weird.is_current);
        let current = files
            .iter()
            .find(|f| f.filename.starts_with("current-"))
            .unwrap();
        assert!(current.is_current);
        assert_eq!(current.seq, 1);
    }

    #[test]
    fn rejects_path_traversal() {
        let dir = temp_dir();
        assert!(safe_log_path(dir.path(), "../escape.log").is_none());
        assert!(safe_log_path(dir.path(), "..").is_none());
        assert!(safe_log_path(dir.path(), "ok.log").is_some());
        // Substring `..` in a basename is fine (not a path component).
        assert!(safe_log_path(dir.path(), "foo..bar.log").is_some());
    }

    #[test]
    fn delete_rejects_invalid_names() {
        let dir = temp_dir();
        let err = delete_log_files(dir.path(), &["../escape.log".into()]).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidInput);
    }

    #[test]
    fn delete_mixed_invalid_does_not_remove_valid() {
        let dir = temp_dir();
        let name = "000001-20260101120000.log".to_string();
        fs::write(dir.path().join(&name), "x\n").unwrap();
        let err =
            delete_log_files(dir.path(), &[name.clone(), "../escape.log".into()]).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidInput);
        assert!(
            dir.path().join(&name).host_is_file(),
            "valid file must remain after mixed reject"
        );
    }

    #[test]
    fn delete_is_idempotent() {
        let dir = temp_dir();
        let name = "000001-20260101120000.log".to_string();
        fs::write(dir.path().join(&name), "x\n").unwrap();
        delete_log_files(dir.path(), std::slice::from_ref(&name)).unwrap();
        assert!(!dir.path().join(&name).exists());
        delete_log_files(dir.path(), std::slice::from_ref(&name)).unwrap();
    }

    #[test]
    fn get_rejects_oversized_file() {
        let dir = temp_dir();
        let name = "huge.log";
        let path = dir.path().join(name);
        let chunk = vec![b'x'; 64 * 1024];
        let mut file = fs::File::create(&path).unwrap();
        use std::io::Write;
        let mut written = 0_u64;
        while written <= MAX_LOG_GET_BYTES {
            file.write_all(&chunk).unwrap();
            written += chunk.len() as u64;
        }
        drop(file);
        let err = read_log_file(dir.path(), name).unwrap_err();
        assert!(matches!(err, UprivError::LogFileTooLarge { .. }));
    }

    #[test]
    fn log_file_info_wire_matches_shared_fixture() {
        let info = LogFileInfo {
            filename: "current-000001-20260101120000.log".into(),
            seq: 1,
            is_current: true,
            created_at: "2026-01-01T12:00:00.000Z".into(),
            size_bytes: 42,
            line_count: 3,
            line_count_exact: true,
            content: String::new(),
        };
        let actual = serde_json::to_value(&info).expect("serialize");
        let fixture: serde_json::Value = serde_json::from_str(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../apps/shared/src/domain/logs/tests/log-file-info.wire.json"
        )))
        .expect("fixture");
        assert_eq!(actual, fixture);
    }
}
