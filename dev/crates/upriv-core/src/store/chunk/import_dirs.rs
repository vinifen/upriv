//! Keep the two directories that name a native Linux import open from
//! creation through publication. Relative operations use the held directories
//! even if the removable drive's mount point is reused.
use std::collections::BTreeMap;
use std::fs::{File, OpenOptions};
use std::io;
use std::os::fd::AsRawFd;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use super::{KnownShards, Result};
use crate::vault::new_files::flush_each;

/// The shard folder a native Linux import makes its blob in, held with the
/// session's `data/` from the blob's creation until the file is named.
pub(super) struct ImportDirs {
    /// The session's `data/`, held since its unlock.
    data: Arc<File>,
    /// The shard folder, opened through `data`.
    shard: File,
    /// The shard folder's path, which with its parent must still name the
    /// held folders.
    name: PathBuf,
}

/// The folder at `path`, refusing a link in its place.
fn directory(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(path)
}

/// `child`'s name inside the held folder `parent`, reached through it
/// whatever its path names meanwhile.
fn relative(parent: &File, child: &Path) -> PathBuf {
    PathBuf::from(format!("/proc/self/fd/{}", parent.as_raw_fd()))
        .join(child.file_name().expect("generated blob or shard name"))
}

/// The mount `file` is on: a bind mount can have the same device number as
/// its parent.
fn mount_id(file: &File) -> io::Result<u64> {
    let info = std::fs::read_to_string(format!("/proc/self/fdinfo/{}", file.as_raw_fd()))?;
    info.lines()
        .find_map(|line| line.strip_prefix("mnt_id:"))
        .and_then(|value| value.trim().parse().ok())
        .ok_or_else(|| io::Error::other("missing import mount identity"))
}

/// The held `file` is still what `path` names.
fn matching(file: &File, path: &Path) -> io::Result<()> {
    let held = file.metadata()?;
    let named = std::fs::symlink_metadata(path)?;
    if (held.dev(), held.ino()) != (named.dev(), named.ino()) {
        return Err(io::Error::other("import directory changed"));
    }
    Ok(())
}

impl KnownShards {
    /// Hold the directory that belonged to this session at unlock. If it
    /// cannot be opened, reading the vault remains possible.
    pub(crate) fn bind_data(&self, path: &Path) {
        if !crate::host_fs::is_bridge_path(path) {
            let data = directory(path).map(Arc::new);
            self.lock().data = Some(data);
        }
    }

    /// The session's `data/`, while it is still what `path` names.
    fn data(&self, path: &Path) -> Result<Arc<File>> {
        let data = match self.lock().data.as_ref() {
            Some(Ok(data)) => data.clone(),
            Some(Err(error)) => return Err(io::Error::from(error.kind()).into()),
            None => return Err(io::Error::other("missing import directory handle").into()),
        };
        matching(&data, path)?;
        Ok(data)
    }
}

impl ImportDirs {
    /// Hold the shard folder of the blob at `path`, made in the session's
    /// `data/` when missing; one on another mount is refused.
    pub(super) fn open(path: &Path, known: &KnownShards) -> Result<Self> {
        let name = path.parent().expect("generated shard path").to_owned();
        let data = known.data(name.parent().expect("generated data path"))?;
        let child = relative(&data, &name);
        match crate::host_fs::create_dir_private(&child) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error.into()),
        }
        let shard = directory(&child)?;
        if shard.metadata()?.dev() != data.metadata()?.dev()
            || mount_id(&shard)? != mount_id(&data)?
        {
            return Err(io::Error::other("import shard on another mount").into());
        }
        let dirs = Self { data, shard, name };
        dirs.verify()?;
        Ok(dirs)
    }

    /// The blob at `path`, reached through the held shard folder.
    pub(super) fn anchored(&self, path: &Path) -> PathBuf {
        relative(&self.shard, path)
    }

    /// Both held folders are still what their paths name.
    pub(super) fn verify(&self) -> Result<()> {
        matching(&self.data, self.name.parent().expect("generated data path"))?;
        matching(&self.shard, &self.name)?;
        Ok(())
    }

    /// Flush the shard folders `held`, each once and many at once, then
    /// `data/` unless an import of the session flushed it after each of these
    /// very folders existed; `known` then knows them all.
    pub(super) fn sync(held: Vec<&Self>, known: &KnownShards) -> Result<()> {
        // Every blob holds its shard folder by a handle of its own.
        let mut shards = BTreeMap::new();
        for dirs in held {
            dirs.verify()?;
            let meta = dirs.shard.metadata()?;
            shards.entry((meta.dev(), meta.ino())).or_insert(dirs);
        }
        #[cfg(test)]
        for dirs in shards.values() {
            crate::paths::check_name_flush(&dirs.name)?;
        }
        flush_each(shards.values(), |dirs| Ok(dirs.shard.sync_all()?))?;
        shards.retain(|identity, dirs| known.lock().imports.get(&dirs.name) != Some(identity));
        let Some(dirs) = shards.values().next() else {
            return Ok(());
        };
        #[cfg(test)]
        crate::paths::check_name_flush(dirs.name.parent().unwrap())?;
        dirs.data.sync_all()?;
        for dirs in shards.values() {
            dirs.verify()?;
        }
        let mut names = known.lock();
        for (identity, dirs) in shards {
            names.paths.insert(dirs.name.clone());
            names.imports.insert(dirs.name.clone(), identity);
        }
        Ok(())
    }
}
