//! FUSE session over daemon callbacks. Plaintext stays in the reply buffers.

use std::collections::HashMap;
use std::ffi::{CStr, CString, OsStr};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use fuser::{
    FileAttr, FileType, Filesystem, MountOption, ReplyAttr, ReplyCreate, ReplyData, ReplyDirectory,
    ReplyEmpty, ReplyEntry, ReplyWrite, Request, FUSE_ROOT_ID,
};
use libc::{c_char, EEXIST, EINVAL, EIO, ENOENT, ENOTCONN, EPERM};
use upriv_fuse_abi::{FuseHost, FuseStat};

const TTL: Duration = Duration::from_secs(1);
/// The size programs are told to read and write at once.
const IO_BLOCK: u32 = 256 * 1024;
/// The longest name of a file, in bytes.
const NAME_MAX: u32 = 255;
const CLEAN_UNMOUNT_ATTEMPTS: usize = 5;
const CLEAN_UNMOUNT_RETRY_DELAY: Duration = Duration::from_millis(40);
const CLEAN_UNMOUNT_JOIN_WAIT: Duration = Duration::from_secs(2);
const LAZY_UNMOUNT_GRACE_WAIT: Duration = Duration::from_millis(50);
const ABORT_JOIN_WAIT: Duration = Duration::from_secs(1);
const THREAD_POLL_INTERVAL: Duration = Duration::from_millis(10);
/// Empty mount-root file so Tracker skips the tree. Not a vault node.
const TRACKER_NOMEDIA: &str = ".nomedia";
const INTERNAL_WORKSPACE_FILE: &str = ".upriv-workspace.json";
const SEED_LOGICAL_PATH: &str = "upriv-seed.txt";
const PLAIN_RESERVED_PREFIX: &str = ".upriv-plain";

fn synthetic_tracker_nomedia(logical: &str, in_index: bool) -> bool {
    logical == TRACKER_NOMEDIA && !in_index
}

fn parent_logical(path: &str) -> Option<&str> {
    path.rsplit_once('/').map(|(parent, _)| parent)
}

fn file_name(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// Same reserved paths as `is_reserved_logical` in upriv-core: the seed file
/// only at the mount root, the workspace file in every directory, and any
/// name that starts with `.upriv-plain`.
fn hidden_from_mount(logical: &str) -> bool {
    file_name(logical) == INTERNAL_WORKSPACE_FILE
        || logical == SEED_LOGICAL_PATH
        || logical
            .split('/')
            .any(|part| part.starts_with(PLAIN_RESERVED_PREFIX))
}

struct EncryptedFs {
    host: FuseHost,
    root: CString,
    vault_id: CString,
    uid: u32,
    gid: u32,
    /// The date of what the vault keeps none for: its top folder and the
    /// `.nomedia` made here.
    mounted_at: SystemTime,
    inodes: Mutex<InodeTable>,
    stopped: Arc<AtomicBool>,
}

#[derive(Default)]
struct InodeTable {
    by_ino: HashMap<u64, String>,
    by_path: HashMap<String, u64>,
    next: u64,
}

impl InodeTable {
    fn new() -> Self {
        let mut table = Self {
            by_ino: HashMap::new(),
            by_path: HashMap::new(),
            next: FUSE_ROOT_ID + 1,
        };
        table.by_ino.insert(FUSE_ROOT_ID, String::new());
        table.by_path.insert(String::new(), FUSE_ROOT_ID);
        table
    }

    fn ino_for(&mut self, logical: &str) -> u64 {
        if let Some(ino) = self.by_path.get(logical) {
            return *ino;
        }
        let ino = self.next;
        self.next += 1;
        self.by_path.insert(logical.to_string(), ino);
        self.by_ino.insert(ino, logical.to_string());
        ino
    }

    fn path(&self, ino: u64) -> Option<String> {
        self.by_ino.get(&ino).cloned()
    }

    fn remap_path(&mut self, from: &str, to: &str) {
        if from == to {
            return;
        }
        self.forget_path(to);
        let mut pairs: Vec<(u64, String)> = Vec::new();
        if let Some(ino) = self.by_path.remove(from) {
            self.by_ino.remove(&ino);
            pairs.push((ino, to.to_string()));
        }
        let prefix = format!("{from}/");
        let children: Vec<(String, u64)> = self
            .by_path
            .iter()
            .filter(|(path, _)| path.starts_with(&prefix))
            .map(|(path, ino)| (path.clone(), *ino))
            .collect();
        for (old, ino) in children {
            self.by_path.remove(&old);
            self.by_ino.remove(&ino);
            let rest = &old[from.len()..];
            pairs.push((ino, format!("{to}{rest}")));
        }
        for (ino, path) in pairs {
            self.by_path.insert(path.clone(), ino);
            self.by_ino.insert(ino, path);
        }
    }

    fn forget_path(&mut self, logical: &str) {
        if let Some(ino) = self.by_path.remove(logical) {
            self.by_ino.remove(&ino);
        }
        let prefix = format!("{logical}/");
        let children: Vec<String> = self
            .by_path
            .keys()
            .filter(|path| path.starts_with(&prefix))
            .cloned()
            .collect();
        for child in children {
            if let Some(ino) = self.by_path.remove(&child) {
                self.by_ino.remove(&ino);
            }
        }
    }
}

fn logical_c(logical: &str) -> Result<CString, i32> {
    CString::new(logical).map_err(|_| EINVAL)
}

impl EncryptedFs {
    fn is_stopped(&self) -> bool {
        self.stopped.load(Ordering::Acquire)
    }

    fn stat(&self, logical: &str) -> Result<FuseStat, i32> {
        let logical = logical_c(logical)?;
        let mut out = FuseStat {
            size: 0,
            modified_ms: 0,
            found: 0,
            is_dir: 0,
        };
        let rc = unsafe {
            (self.host.stat)(
                self.root.as_ptr(),
                self.vault_id.as_ptr(),
                logical.as_ptr(),
                &mut out,
            )
        };
        if rc == 0 {
            Ok(out)
        } else {
            Err(rc)
        }
    }

    fn list(&self, parent: &str) -> Result<Vec<(String, bool)>, i32> {
        let parent = logical_c(parent)?;
        let mut out = Vec::new();
        let rc = unsafe {
            (self.host.list)(
                self.root.as_ptr(),
                self.vault_id.as_ptr(),
                parent.as_ptr(),
                list_visit,
                (&mut out as *mut Vec<(String, bool)>).cast(),
            )
        };
        if rc == 0 {
            Ok(out)
        } else {
            Err(rc)
        }
    }

    fn is_synthetic_nomedia(&self, logical: &str) -> Result<bool, i32> {
        if logical != TRACKER_NOMEDIA {
            return Ok(false);
        }
        let stat = self.stat(logical)?;
        Ok(synthetic_tracker_nomedia(logical, stat.found != 0))
    }

    fn dir_attr(&self, ino: u64, time: SystemTime) -> FileAttr {
        FileAttr {
            ino,
            size: 0,
            blocks: 0,
            atime: time,
            mtime: time,
            ctime: time,
            crtime: time,
            kind: FileType::Directory,
            perm: 0o700,
            nlink: 2,
            uid: self.uid,
            gid: self.gid,
            rdev: 0,
            blksize: IO_BLOCK,
            flags: 0,
        }
    }

    fn file_attr(&self, ino: u64, size: u64, time: SystemTime) -> FileAttr {
        FileAttr {
            ino,
            size,
            blocks: size.div_ceil(512),
            atime: time,
            mtime: time,
            ctime: time,
            crtime: time,
            kind: FileType::RegularFile,
            perm: 0o600,
            nlink: 1,
            uid: self.uid,
            gid: self.gid,
            rdev: 0,
            blksize: IO_BLOCK,
            flags: 0,
        }
    }

    fn attr_for(&self, logical: &str) -> Result<FileAttr, i32> {
        let mut inodes = self
            .inodes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if logical.is_empty() {
            return Ok(self.dir_attr(FUSE_ROOT_ID, self.mounted_at));
        }
        let ino = inodes.ino_for(logical);
        drop(inodes);
        if self.is_synthetic_nomedia(logical)? {
            return Ok(self.file_attr(ino, 0, self.mounted_at));
        }
        let stat = self.stat(logical)?;
        if stat.found == 0 {
            return Err(ENOENT);
        }
        let time = UNIX_EPOCH + Duration::from_millis(stat.modified_ms);
        if stat.is_dir != 0 {
            Ok(self.dir_attr(ino, time))
        } else {
            Ok(self.file_attr(ino, stat.size, time))
        }
    }

    fn remove_node(&mut self, parent: u64, name: &OsStr, reply: ReplyEmpty) {
        let Some(name) = name.to_str() else {
            reply.error(EPERM);
            return;
        };
        let inodes = self
            .inodes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(parent_path) = inodes.path(parent) else {
            reply.error(ENOENT);
            return;
        };
        drop(inodes);
        let logical = child_path(&parent_path, name);
        match self.is_synthetic_nomedia(&logical) {
            Ok(true) => {
                reply.error(EPERM);
                return;
            }
            Ok(false) => {}
            Err(code) => {
                reply.error(code);
                return;
            }
        }
        match self.delete(&logical) {
            Ok(()) => {
                self.inodes
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .forget_path(&logical);
                reply.ok();
            }
            Err(code) => reply.error(code),
        }
    }

    fn delete(&self, logical: &str) -> Result<(), i32> {
        let logical = logical_c(logical)?;
        let rc = unsafe {
            (self.host.delete)(self.root.as_ptr(), self.vault_id.as_ptr(), logical.as_ptr())
        };
        if rc == 0 {
            Ok(())
        } else {
            Err(rc)
        }
    }

    fn rmdir_at(&self, logical: &str) -> Result<(), i32> {
        let logical = logical_c(logical)?;
        let rc = unsafe {
            (self.host.rmdir)(self.root.as_ptr(), self.vault_id.as_ptr(), logical.as_ptr())
        };
        if rc == 0 {
            Ok(())
        } else {
            Err(rc)
        }
    }

    fn mkdir_at(&self, logical: &str) -> Result<(), i32> {
        let logical = logical_c(logical)?;
        let rc = unsafe {
            (self.host.mkdir)(self.root.as_ptr(), self.vault_id.as_ptr(), logical.as_ptr())
        };
        if rc == 0 {
            Ok(())
        } else {
            Err(rc)
        }
    }

    fn create_at(&self, parent: &str, name: &str) -> Result<(), i32> {
        let parent = logical_c(parent)?;
        let name = logical_c(name)?;
        let rc = unsafe {
            (self.host.create_file)(
                self.root.as_ptr(),
                self.vault_id.as_ptr(),
                parent.as_ptr(),
                name.as_ptr(),
            )
        };
        if rc == 0 {
            Ok(())
        } else {
            Err(rc)
        }
    }

    fn truncate_at(&self, logical: &str, size: u64) -> Result<(), i32> {
        let logical = logical_c(logical)?;
        let rc = unsafe {
            (self.host.truncate)(
                self.root.as_ptr(),
                self.vault_id.as_ptr(),
                logical.as_ptr(),
                size,
            )
        };
        if rc == 0 {
            Ok(())
        } else {
            Err(rc)
        }
    }

    fn read_at(&self, logical: &str, offset: u64, size: u64) -> Result<OwnedBuf, i32> {
        let logical = logical_c(logical)?;
        let mut ptr = std::ptr::null_mut();
        let mut len = 0usize;
        let rc = unsafe {
            (self.host.read_range)(
                self.root.as_ptr(),
                self.vault_id.as_ptr(),
                logical.as_ptr(),
                offset,
                size,
                &mut ptr,
                &mut len,
            )
        };
        if rc != 0 {
            return Err(rc);
        }
        Ok(OwnedBuf {
            free_buf: self.host.free_buf,
            ptr,
            len,
        })
    }

    fn write_at(&self, logical: &str, offset: u64, data: &[u8]) -> Result<(), i32> {
        let logical = logical_c(logical)?;
        let rc = unsafe {
            (self.host.write_range)(
                self.root.as_ptr(),
                self.vault_id.as_ptr(),
                logical.as_ptr(),
                offset,
                data.as_ptr(),
                data.len(),
            )
        };
        if rc == 0 {
            Ok(())
        } else {
            Err(rc)
        }
    }

    /// Seal every change the daemon left for the next index seal.
    fn flush_store(&self) -> Result<(), i32> {
        let rc = unsafe { (self.host.flush)(self.root.as_ptr(), self.vault_id.as_ptr()) };
        if rc == 0 {
            Ok(())
        } else {
            Err(rc)
        }
    }

    fn relocate_at(
        &self,
        from: &str,
        new_parent: &str,
        new_name: &str,
        replace: bool,
    ) -> Result<(), i32> {
        let from = logical_c(from)?;
        let new_parent = logical_c(new_parent)?;
        let new_name = logical_c(new_name)?;
        let rc = unsafe {
            (self.host.relocate)(
                self.root.as_ptr(),
                self.vault_id.as_ptr(),
                from.as_ptr(),
                new_parent.as_ptr(),
                new_name.as_ptr(),
                u8::from(replace),
            )
        };
        if rc == 0 {
            Ok(())
        } else {
            Err(rc)
        }
    }
}

struct OwnedBuf {
    free_buf: unsafe extern "C" fn(*mut u8, usize),
    ptr: *mut u8,
    len: usize,
}

impl OwnedBuf {
    fn as_slice(&self) -> &[u8] {
        if self.ptr.is_null() || self.len == 0 {
            &[]
        } else {
            unsafe { std::slice::from_raw_parts(self.ptr, self.len) }
        }
    }
}

impl Drop for OwnedBuf {
    fn drop(&mut self) {
        unsafe { (self.free_buf)(self.ptr, self.len) };
        self.ptr = std::ptr::null_mut();
        self.len = 0;
    }
}

fn child_path(parent: &str, name: &str) -> String {
    if parent.is_empty() {
        name.to_string()
    } else {
        format!("{parent}/{name}")
    }
}

unsafe extern "C" fn list_visit(ctx: *mut libc::c_void, path: *const c_char, is_dir: u8) {
    if ctx.is_null() || path.is_null() {
        return;
    }
    let list = unsafe { &mut *ctx.cast::<Vec<(String, bool)>>() };
    let Ok(path) = unsafe { CStr::from_ptr(path) }.to_str() else {
        return;
    };
    list.push((path.to_string(), is_dir != 0));
}

impl Filesystem for EncryptedFs {
    fn lookup(&mut self, _req: &Request<'_>, parent: u64, name: &OsStr, reply: ReplyEntry) {
        if self.is_stopped() {
            reply.error(ENOTCONN);
            return;
        }
        let Some(name) = name.to_str() else {
            reply.error(ENOENT);
            return;
        };
        let inodes = self
            .inodes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(parent_path) = inodes.path(parent) else {
            reply.error(ENOENT);
            return;
        };
        drop(inodes);
        let logical = child_path(&parent_path, name);
        if hidden_from_mount(&logical) {
            reply.error(ENOENT);
            return;
        }
        match self.attr_for(&logical) {
            Ok(attr) => reply.entry(&TTL, &attr, 0),
            Err(code) => reply.error(code),
        }
    }

    fn getattr(&mut self, _req: &Request<'_>, ino: u64, _fh: Option<u64>, reply: ReplyAttr) {
        if self.is_stopped() {
            reply.error(ENOTCONN);
            return;
        }
        let inodes = self
            .inodes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(path) = inodes.path(ino) else {
            reply.error(ENOENT);
            return;
        };
        drop(inodes);
        match self.attr_for(&path) {
            Ok(attr) => reply.attr(&TTL, &attr),
            Err(code) => reply.error(code),
        }
    }

    fn opendir(&mut self, _req: &Request<'_>, ino: u64, _flags: i32, reply: fuser::ReplyOpen) {
        if self.is_stopped() {
            reply.error(ENOTCONN);
            return;
        }
        let inodes = self
            .inodes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if inodes.path(ino).is_none() {
            reply.error(ENOENT);
            return;
        }
        reply.opened(0, 0);
    }

    fn readdir(
        &mut self,
        _req: &Request<'_>,
        ino: u64,
        _fh: u64,
        offset: i64,
        mut reply: ReplyDirectory,
    ) {
        if self.is_stopped() {
            reply.error(ENOTCONN);
            return;
        }
        let inodes = self
            .inodes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(parent) = inodes.path(ino) else {
            reply.error(ENOENT);
            return;
        };
        drop(inodes);
        let children = match self.list(&parent) {
            Ok(children) => children,
            Err(code) => {
                reply.error(code);
                return;
            }
        };
        let mut entries: Vec<(u64, FileType, String)> = Vec::new();
        let mut table = self
            .inodes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let parent_ino = match parent_logical(&parent) {
            Some(path) => table.ino_for(path),
            None => FUSE_ROOT_ID,
        };
        entries.push((ino, FileType::Directory, ".".into()));
        entries.push((parent_ino, FileType::Directory, "..".into()));
        for (path, is_dir) in children {
            let child_ino = table.ino_for(&path);
            let name = file_name(&path).to_string();
            let kind = if is_dir {
                FileType::Directory
            } else {
                FileType::RegularFile
            };
            entries.push((child_ino, kind, name));
        }
        if parent.is_empty() && !entries.iter().any(|(_, _, name)| name == TRACKER_NOMEDIA) {
            let nomedia = table.ino_for(TRACKER_NOMEDIA);
            entries.push((nomedia, FileType::RegularFile, TRACKER_NOMEDIA.into()));
        }
        drop(table);
        for (index, (child_ino, kind, name)) in
            entries.into_iter().enumerate().skip(offset as usize)
        {
            if reply.add(child_ino, (index + 1) as i64, kind, name) {
                break;
            }
        }
        reply.ok();
    }

    fn open(&mut self, _req: &Request<'_>, ino: u64, _flags: i32, reply: fuser::ReplyOpen) {
        if self.is_stopped() {
            reply.error(ENOTCONN);
            return;
        }
        let inodes = self
            .inodes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if inodes.path(ino).is_none() {
            reply.error(ENOENT);
            return;
        }
        reply.opened(0, 0);
    }

    fn read(
        &mut self,
        _req: &Request<'_>,
        ino: u64,
        _fh: u64,
        offset: i64,
        size: u32,
        _flags: i32,
        _lock: Option<u64>,
        reply: ReplyData,
    ) {
        if self.is_stopped() {
            reply.error(ENOTCONN);
            return;
        }
        let inodes = self
            .inodes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(path) = inodes.path(ino) else {
            reply.error(ENOENT);
            return;
        };
        drop(inodes);
        match self.is_synthetic_nomedia(&path) {
            Ok(true) => {
                reply.data(&[]);
                return;
            }
            Ok(false) => {}
            Err(code) => {
                reply.error(code);
                return;
            }
        }
        match self.read_at(&path, offset as u64, size as u64) {
            Ok(bytes) => reply.data(bytes.as_slice()),
            Err(code) => reply.error(code),
        }
    }

    fn write(
        &mut self,
        _req: &Request<'_>,
        ino: u64,
        _fh: u64,
        offset: i64,
        data: &[u8],
        _write_flags: u32,
        _flags: i32,
        _lock: Option<u64>,
        reply: ReplyWrite,
    ) {
        if self.is_stopped() {
            reply.error(ENOTCONN);
            return;
        }
        let inodes = self
            .inodes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(path) = inodes.path(ino) else {
            reply.error(ENOENT);
            return;
        };
        drop(inodes);
        match self.is_synthetic_nomedia(&path) {
            Ok(true) => {
                reply.error(EPERM);
                return;
            }
            Ok(false) => {}
            Err(code) => {
                reply.error(code);
                return;
            }
        }
        match self.write_at(&path, offset as u64, data) {
            Ok(()) => reply.written(data.len() as u32),
            Err(code) => reply.error(code),
        }
    }

    fn mkdir(
        &mut self,
        _req: &Request<'_>,
        parent: u64,
        name: &OsStr,
        _mode: u32,
        _umask: u32,
        reply: ReplyEntry,
    ) {
        if self.is_stopped() {
            reply.error(ENOTCONN);
            return;
        }
        let Some(name) = name.to_str() else {
            reply.error(EPERM);
            return;
        };
        let inodes = self
            .inodes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(parent_path) = inodes.path(parent) else {
            reply.error(ENOENT);
            return;
        };
        drop(inodes);
        let logical = child_path(&parent_path, name);
        match self.is_synthetic_nomedia(&logical) {
            Ok(true) => {
                reply.error(EPERM);
                return;
            }
            Ok(false) => {}
            Err(code) => {
                reply.error(code);
                return;
            }
        }
        match self.mkdir_at(&logical) {
            Ok(()) => match self.attr_for(&logical) {
                Ok(attr) => reply.entry(&TTL, &attr, 0),
                Err(code) => reply.error(code),
            },
            Err(code) => reply.error(code),
        }
    }

    fn create(
        &mut self,
        _req: &Request<'_>,
        parent: u64,
        name: &OsStr,
        _mode: u32,
        _umask: u32,
        flags: i32,
        reply: ReplyCreate,
    ) {
        if self.is_stopped() {
            reply.error(ENOTCONN);
            return;
        }
        let Some(name) = name.to_str() else {
            reply.error(EPERM);
            return;
        };
        let inodes = self
            .inodes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(parent_path) = inodes.path(parent) else {
            reply.error(ENOENT);
            return;
        };
        drop(inodes);
        let logical = child_path(&parent_path, name);
        match self.is_synthetic_nomedia(&logical) {
            Ok(true) => {
                reply.error(EPERM);
                return;
            }
            Ok(false) => {}
            Err(code) => {
                reply.error(code);
                return;
            }
        }
        match self.create_at(&parent_path, name) {
            Ok(()) => match self.attr_for(&logical) {
                Ok(attr) => reply.created(&TTL, &attr, 0, 0, 0),
                Err(code) => reply.error(code),
            },
            Err(code) if code == EEXIST && flags & libc::O_EXCL == 0 => {
                match self.attr_for(&logical) {
                    Ok(attr) if attr.kind == FileType::RegularFile => {
                        if flags & libc::O_TRUNC != 0 {
                            if let Err(code) = self.truncate_at(&logical, 0) {
                                reply.error(code);
                                return;
                            }
                            match self.attr_for(&logical) {
                                Ok(attr) => reply.created(&TTL, &attr, 0, 0, 0),
                                Err(code) => reply.error(code),
                            }
                        } else {
                            reply.created(&TTL, &attr, 0, 0, 0);
                        }
                    }
                    Ok(_) => reply.error(EEXIST),
                    Err(code) => reply.error(code),
                }
            }
            Err(code) => reply.error(code),
        }
    }

    fn unlink(&mut self, _req: &Request<'_>, parent: u64, name: &OsStr, reply: ReplyEmpty) {
        if self.is_stopped() {
            reply.error(ENOTCONN);
            return;
        }
        self.remove_node(parent, name, reply);
    }

    fn rmdir(&mut self, _req: &Request<'_>, parent: u64, name: &OsStr, reply: ReplyEmpty) {
        if self.is_stopped() {
            reply.error(ENOTCONN);
            return;
        }
        let Some(name) = name.to_str() else {
            reply.error(EPERM);
            return;
        };
        let inodes = self
            .inodes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(parent_path) = inodes.path(parent) else {
            reply.error(ENOENT);
            return;
        };
        drop(inodes);
        let logical = child_path(&parent_path, name);
        match self.rmdir_at(&logical) {
            Ok(()) => {
                self.inodes
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .forget_path(&logical);
                reply.ok();
            }
            Err(code) => reply.error(code),
        }
    }

    fn rename(
        &mut self,
        _req: &Request<'_>,
        parent: u64,
        name: &OsStr,
        newparent: u64,
        newname: &OsStr,
        flags: u32,
        reply: ReplyEmpty,
    ) {
        if self.is_stopped() {
            reply.error(ENOTCONN);
            return;
        }
        let (Some(name), Some(newname)) = (name.to_str(), newname.to_str()) else {
            reply.error(EPERM);
            return;
        };
        let inodes = self
            .inodes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(parent_path) = inodes.path(parent) else {
            reply.error(ENOENT);
            return;
        };
        let Some(new_parent) = inodes.path(newparent) else {
            reply.error(ENOENT);
            return;
        };
        drop(inodes);
        let from = child_path(&parent_path, name);
        let replace = flags & libc::RENAME_NOREPLACE == 0;
        let dest_logical = child_path(&new_parent, newname);
        match (
            self.is_synthetic_nomedia(&from),
            self.is_synthetic_nomedia(&dest_logical),
        ) {
            (Ok(true), _) | (_, Ok(true)) => {
                reply.error(EPERM);
                return;
            }
            (Err(code), _) | (_, Err(code)) => {
                reply.error(code);
                return;
            }
            (Ok(false), Ok(false)) => {}
        }
        match self.relocate_at(&from, &new_parent, newname, replace) {
            Ok(()) => {
                self.inodes
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .remap_path(&from, &dest_logical);
                reply.ok();
            }
            Err(code) => reply.error(code),
        }
    }

    fn setattr(
        &mut self,
        _req: &Request<'_>,
        ino: u64,
        _mode: Option<u32>,
        _uid: Option<u32>,
        _gid: Option<u32>,
        size: Option<u64>,
        _atime: Option<fuser::TimeOrNow>,
        _mtime: Option<fuser::TimeOrNow>,
        _ctime: Option<SystemTime>,
        _fh: Option<u64>,
        _crtime: Option<SystemTime>,
        _chgtime: Option<SystemTime>,
        _bkuptime: Option<SystemTime>,
        _flags: Option<u32>,
        reply: ReplyAttr,
    ) {
        if self.is_stopped() {
            reply.error(ENOTCONN);
            return;
        }
        let inodes = self
            .inodes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(path) = inodes.path(ino) else {
            reply.error(ENOENT);
            return;
        };
        drop(inodes);
        if let Some(size) = size {
            match self.is_synthetic_nomedia(&path) {
                Ok(true) => {
                    reply.error(EPERM);
                    return;
                }
                Ok(false) => {}
                Err(code) => {
                    reply.error(code);
                    return;
                }
            }
            if let Err(code) = self.truncate_at(&path, size) {
                reply.error(code);
                return;
            }
        }
        match self.attr_for(&path) {
            Ok(attr) => reply.attr(&TTL, &attr),
            Err(code) => reply.error(code),
        }
    }

    /// `fsync` of a file: seals every pending change before it returns.
    ///
    /// Closing a descriptor seals nothing: what was written through it is
    /// already in the store, and the index naming it waits for the daemon's
    /// next seal, at most about 2 s away (SDD write-through, RF-49b). So
    /// `flush` and `release` keep `fuser`'s answers: `ENOSYS` to the first
    /// `flush`, after which the kernel sends no more, and `ok` to `release`.
    fn fsync(
        &mut self,
        _req: &Request<'_>,
        _ino: u64,
        _fh: u64,
        _datasync: bool,
        reply: ReplyEmpty,
    ) {
        if self.is_stopped() {
            reply.error(ENOTCONN);
            return;
        }
        match self.flush_store() {
            Ok(()) => reply.ok(),
            Err(code) => reply.error(code),
        }
    }

    /// `fsync` of a folder, as a program does after a create, a rename, or
    /// a delete in it: seals every pending change before it returns.
    fn fsyncdir(
        &mut self,
        _req: &Request<'_>,
        _ino: u64,
        _fh: u64,
        _datasync: bool,
        reply: ReplyEmpty,
    ) {
        if self.is_stopped() {
            reply.error(ENOTCONN);
            return;
        }
        match self.flush_store() {
            Ok(()) => reply.ok(),
            Err(code) => reply.error(code),
        }
    }

    /// The space of the drive that holds the data folder, where what is written
    /// here ends up, so a program that checks it first knows whether a copy
    /// fits. Both block sizes are the unit the drive counts in: some programs
    /// multiply by the first one.
    fn statfs(&mut self, _req: &Request<'_>, _ino: u64, reply: fuser::ReplyStatfs) {
        if self.is_stopped() {
            reply.error(ENOTCONN);
            return;
        }
        match drive_space(&self.root) {
            Ok(drive) => reply.statfs(
                drive.f_blocks,
                drive.f_bfree,
                drive.f_bavail,
                drive.f_files,
                drive.f_ffree,
                drive.f_frsize as u32,
                NAME_MAX,
                drive.f_frsize as u32,
            ),
            Err(code) => reply.error(code),
        }
    }
}

/// What the drive that holds `path` says of its space.
fn drive_space(path: &CStr) -> Result<libc::statvfs64, i32> {
    // SAFETY: `statvfs64` is plain numbers, `path` ends in a NUL, and the call
    // writes only `st`.
    let mut st: libc::statvfs64 = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs64(path.as_ptr(), &mut st) } != 0 {
        return Err(std::io::Error::last_os_error()
            .raw_os_error()
            .unwrap_or(EIO));
    }
    Ok(st)
}

struct LiveMount {
    session: Option<fuser::BackgroundSession>,
    mount_point: PathBuf,
    conn_id: Option<u32>,
    stopped: Arc<AtomicBool>,
}

/// `point` with the links above it resolved, so the unmount reaches this mount
/// also when one of them leads elsewhere by then.
fn real_place(point: &Path) -> PathBuf {
    let real = || {
        Some(
            point
                .parent()?
                .canonicalize()
                .ok()?
                .join(point.file_name()?),
        )
    };
    real().unwrap_or_else(|| point.to_path_buf())
}

fn capture_fuse_conn_id(mount_point: &Path, pre_mount_dev: Option<u64>) -> Option<u32> {
    let dev = std::fs::symlink_metadata(mount_point).ok()?.dev();
    if pre_mount_dev == Some(dev) {
        return None;
    }
    let dev = dev as libc::dev_t;
    if libc::major(dev) != 0 {
        return None;
    }
    Some(libc::minor(dev))
}

fn has_fusermount_bin() -> bool {
    for bin in [
        "fusermount3",
        "fusermount",
        "/bin/fusermount3",
        "/bin/fusermount",
        "/usr/bin/fusermount3",
        "/usr/bin/fusermount",
    ] {
        let found = std::process::Command::new(bin)
            .arg("-V")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok();
        if found {
            return true;
        }
    }
    false
}

fn fuse_driver_missing() -> bool {
    if !Path::new("/dev/fuse").exists() {
        return true;
    }
    let non_root = unsafe { libc::geteuid() != 0 };
    non_root && !has_fusermount_bin()
}

fn run_fusermount(mount_point: &Path, lazy: bool) -> bool {
    for bin in ["fusermount3", "fusermount"] {
        let mut cmd = std::process::Command::new(bin);
        if lazy {
            cmd.args(["-u", "-q", "-z", "--"]);
        } else {
            cmd.args(["-u", "-q", "--"]);
        }
        cmd.arg(mount_point)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        match cmd.status() {
            Ok(status) if status.success() => return true,
            Ok(_) => return false,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => return false,
        }
    }
    false
}

fn wait_thread_finished<T>(guard: &std::thread::JoinHandle<T>, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        if guard.is_finished() {
            return true;
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return false;
        }
        std::thread::sleep(remaining.min(THREAD_POLL_INTERVAL));
    }
}

fn try_clean_unmount<T>(mount_point: &Path, guard: &std::thread::JoinHandle<T>) -> bool {
    for attempt in 0..CLEAN_UNMOUNT_ATTEMPTS {
        if guard.is_finished() {
            return true;
        }
        if run_fusermount(mount_point, false) {
            return true;
        }
        if attempt + 1 < CLEAN_UNMOUNT_ATTEMPTS {
            std::thread::sleep(CLEAN_UNMOUNT_RETRY_DELAY);
        }
    }
    guard.is_finished()
}

fn abort_fuse_connection(conn_id: u32) {
    let path = format!("/sys/fs/fuse/connections/{conn_id}/abort");
    let _ = std::fs::write(path, b"1");
}

fn unmount_cleanly(mut live: LiveMount) {
    let Some(session) = live.session.take() else {
        return;
    };
    // Try a non-lazy unmount first while the session is still open so in-flight
    // operations finish and the kernel emits `IN_UNMOUNT` to file managers.
    if try_clean_unmount(&live.mount_point, &session.guard)
        && wait_thread_finished(&session.guard, CLEAN_UNMOUNT_JOIN_WAIT)
    {
        drop(session);
        return;
    }

    // An external process still holds an open descriptor or cwd in the mount.
    // Stop serving vault callbacks first so every op (including root `getattr`)
    // fails with `ENOTCONN` rather than `ENOENT` and never reaches a later
    // reopened session.
    live.stopped.store(true, Ordering::Release);

    // Detach the mount point so close never hangs on an external process.
    let _ = run_fusermount(&live.mount_point, true);

    // If the detached superblock is still alive, abort its fusectl connection
    // so lingering descriptors get `ENOTCONN` immediately and the worker thread
    // exits on `ENODEV` instead of leaking its request buffer.
    if !wait_thread_finished(&session.guard, LAZY_UNMOUNT_GRACE_WAIT) {
        if let Some(conn_id) = live.conn_id {
            abort_fuse_connection(conn_id);
            let _ = wait_thread_finished(&session.guard, ABORT_JOIN_WAIT);
        }
    }
    drop(session);
}

fn write_error(buf: *mut u8, cap: usize, message: &str) {
    if buf.is_null() || cap == 0 {
        return;
    }
    let bytes = message.as_bytes();
    let len = bytes.len().min(cap - 1);
    unsafe {
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), buf, len);
        *buf.add(len) = 0;
    }
}

/// Mount `mount_point`. Null means failure; `error_buf` then holds the reason.
///
/// # Safety
/// `host` is a live [`FuseHost`] for the rest of the process. The three strings
/// are nul-terminated. `error_buf` has `error_cap` bytes.
#[no_mangle]
pub unsafe extern "C" fn upriv_fuse_mount(
    host: *const FuseHost,
    root: *const c_char,
    vault_id: *const c_char,
    mount_point: *const c_char,
    error_buf: *mut u8,
    error_cap: usize,
) -> *mut libc::c_void {
    if host.is_null() || root.is_null() || vault_id.is_null() || mount_point.is_null() {
        write_error(
            error_buf,
            error_cap,
            "FUSE mount helper was called without a session",
        );
        return std::ptr::null_mut();
    }
    let root = unsafe { CStr::from_ptr(root) }.to_owned();
    let vault_id = unsafe { CStr::from_ptr(vault_id) }.to_owned();
    let point = real_place(Path::new(OsStr::from_bytes(
        unsafe { CStr::from_ptr(mount_point) }.to_bytes(),
    )));
    let pre_mount_dev = std::fs::symlink_metadata(&point)
        .ok()
        .map(|meta| meta.dev());
    let uid = unsafe { libc::getuid() };
    let gid = unsafe { libc::getgid() };
    let stopped = Arc::new(AtomicBool::new(false));
    let fs = EncryptedFs {
        host: unsafe { *host },
        root,
        vault_id,
        uid,
        gid,
        mounted_at: SystemTime::now(),
        inodes: Mutex::new(InodeTable::new()),
        stopped: Arc::clone(&stopped),
    };
    let options = [
        MountOption::FSName("upriv".into()),
        MountOption::Subtype("upriv".into()),
        MountOption::DefaultPermissions,
        MountOption::NoAtime,
    ];
    match fuser::spawn_mount2(fs, &point, &options) {
        Ok(session) => {
            let conn_id = capture_fuse_conn_id(&point, pre_mount_dev);
            Box::into_raw(Box::new(LiveMount {
                session: Some(session),
                mount_point: point,
                conn_id,
                stopped,
            }))
            .cast()
        }
        Err(error) => {
            let message = if fuse_driver_missing() {
                format!("FUSE driver missing: {error}")
            } else {
                format!("FUSE mount failed at {}: {error}", point.display())
            };
            write_error(error_buf, error_cap, &message);
            std::ptr::null_mut()
        }
    }
}

/// Unmount the session returned by [`upriv_fuse_mount`].
///
/// # Safety
/// `raw` is null or a pointer returned by [`upriv_fuse_mount`] and not yet freed.
#[no_mangle]
pub unsafe extern "C" fn upriv_fuse_unmount(raw: *mut libc::c_void) {
    if raw.is_null() {
        return;
    }
    let live = unsafe { Box::from_raw(raw.cast::<LiveMount>()) };
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| unmount_cleanly(*live)));
}

#[cfg(test)]
mod inode_tests {
    use super::*;

    #[test]
    fn remap_keeps_ino_and_rewrites_children() {
        let mut table = InodeTable::new();
        let dir = table.ino_for("docs");
        let file = table.ino_for("docs/a.txt");
        let sibling = table.ino_for("other.txt");
        table.remap_path("docs", "inbox");
        assert_eq!(table.path(dir).as_deref(), Some("inbox"));
        assert_eq!(table.path(file).as_deref(), Some("inbox/a.txt"));
        assert_eq!(table.by_path.get("inbox/a.txt").copied(), Some(file));
        assert!(!table.by_path.contains_key("docs/a.txt"));
        assert_eq!(table.path(sibling).as_deref(), Some("other.txt"));
    }

    #[test]
    fn seed_file_is_hidden_only_at_the_mount_root() {
        assert!(hidden_from_mount("upriv-seed.txt"));
        assert!(hidden_from_mount(".upriv-workspace.json"));
        assert!(hidden_from_mount("notes/.upriv-workspace.json"));
        assert!(!hidden_from_mount("notes/upriv-seed.txt"));
        assert!(!hidden_from_mount("notes.txt"));
    }

    #[test]
    fn tracker_nomedia_is_only_a_missing_mount_root_file() {
        assert!(synthetic_tracker_nomedia(".nomedia", false));
        assert!(!synthetic_tracker_nomedia(".nomedia", true));
        assert!(!synthetic_tracker_nomedia("docs/.nomedia", false));
        assert!(!synthetic_tracker_nomedia("notes.txt", false));
    }

    #[test]
    fn remap_overwrite_forgets_destination() {
        let mut table = InodeTable::new();
        let from = table.ino_for("old.txt");
        let dest = table.ino_for("new.txt");
        table.remap_path("old.txt", "new.txt");
        assert_eq!(table.path(from).as_deref(), Some("new.txt"));
        assert!(table.path(dest).is_none());
    }
}
