//! Linux FUSE helper. The daemon `dlopen`s this library when a vault folder
//! is mounted. It links no FUSE library: `fuser` mounts through `fusermount3`
//! (or `fusermount`), from the distro's `fuse3` package, and `/dev/fuse`.

#[cfg(target_os = "linux")]
mod session;

#[cfg(target_os = "linux")]
pub use session::{upriv_fuse_mount, upriv_fuse_unmount};
