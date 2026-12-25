//! Logical tree mutations on a [`VaultIndex`]. Chunk I/O stays in `chunk`.

use std::collections::HashSet;
use std::path::PathBuf;

use super::chunk::{validate_logical_path, RetiredFileChunks, SEED_LOGICAL_PATH};
use super::index::{VaultIndex, VaultNode};
use super::portable::utf8_prefix;
use crate::error::{Result, UprivError};

/// Hidden from the explorer; still a real logical file in `store/`.
pub const INTERNAL_WORKSPACE_FILE: &str = ".upriv-workspace.json";

/// Names that start with this belong to plaintext folder mode: the folder
/// marker and its temporary files.
pub const PLAIN_RESERVED_PREFIX: &str = ".upriv-plain";

/// Folder beside the vault folder in a package, holding what Upriv keeps about
/// the file: the settings and file-manager layout of a `.7z` or plain-text
/// `.zip`, or a backup's `upriv-backup.json`. A vault never holds this name,
/// and every import skips it at any depth, so the folder never becomes a
/// vault file, also when an unpacked export comes in as a folder.
pub const META_DIR: &str = ".upriv-meta";

/// Paths the vault keeps for itself: the seed at the root, the file-manager
/// layout in every folder, anything under a [`PLAIN_RESERVED_PREFIX`] name, and
/// [`META_DIR`]. They are never listed, mounted, exported as vault files, or
/// written to a plaintext folder.
pub fn is_reserved_logical(path: &str) -> bool {
    path == SEED_LOGICAL_PATH
        || file_name(path) == INTERNAL_WORKSPACE_FILE
        || is_plain_internal(path)
        || is_meta_folder(path)
}

/// True when any part of `path` starts with [`PLAIN_RESERVED_PREFIX`].
pub fn is_plain_internal(path: &str) -> bool {
    path.split('/')
        .any(|part| part.starts_with(PLAIN_RESERVED_PREFIX))
}

/// True when any part of `path` is [`META_DIR`].
pub fn is_meta_folder(path: &str) -> bool {
    path.split('/').any(|part| part == META_DIR)
}

/// Paths an import skips instead of refusing: a copy of a plaintext folder
/// carries its marker, a package carries its [`META_DIR`], and neither is
/// vault data.
pub fn is_skipped_on_import(path: &str) -> bool {
    is_plain_internal(path) || is_meta_folder(path)
}

/// A path of Upriv's own that a person's file or folder takes only with a
/// number, as a name already taken: the seed at the root, the file-manager
/// layout in any folder, and [`META_DIR`] (`upriv-seed_2.txt`,
/// `.upriv-workspace_2.json`, `.upriv-meta_2`). A name under
/// [`PLAIN_RESERVED_PREFIX`] keeps that prefix whatever its number, so it is
/// refused, never numbered.
pub fn is_upriv_name(path: &str) -> bool {
    is_reserved_logical(path) && !is_plain_internal(path)
}

/// Longest file or folder name, in bytes of UTF-8 (`NAME_MAX`); matches
/// `@upriv/shared` `LOGICAL_FILE_NAME_MAX_BYTES`.
pub const LOGICAL_NAME_MAX: usize = 255;

/// UI paths are `/notes/a.txt`. Core index paths are `notes/a.txt`. Root is `""` / `"/"`.
/// Every other character is the name's, the spaces around it too: `a.txt ` is
/// not `a.txt`.
pub fn from_ui_path(path: &str) -> Result<String> {
    let stripped = path.strip_prefix('/').unwrap_or(path);
    if stripped.is_empty() {
        return Ok(String::new());
    }
    validate_logical_path(stripped)?;
    Ok(stripped.to_string())
}

pub fn to_ui_path(path: &str) -> String {
    if path.is_empty() {
        "/".into()
    } else {
        format!("/{path}")
    }
}

pub fn parent_logical(path: &str) -> Option<&str> {
    path.rsplit_once('/').map(|(parent, _)| parent)
}

pub fn file_name(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

pub(crate) fn require_parent_dir(index: &VaultIndex, path: &str) -> Result<()> {
    match parent_logical(path) {
        None => Ok(()),
        Some(parent) => match index.find(parent) {
            Some(node) if node.is_dir() => Ok(()),
            Some(_) => Err(UprivError::VaultStoreInvalid {
                path: PathBuf::from(parent),
                detail: "parent is a file".into(),
            }),
            None => Err(UprivError::VaultPathNotFound(parent.into())),
        },
    }
}

fn sibling_names(index: &VaultIndex, parent: &str) -> HashSet<String> {
    index
        .nodes()
        .iter()
        .filter(|node| parent_logical(&node.path).unwrap_or("") == parent)
        .map(|node| file_name(&node.path).to_string())
        .collect()
}

/// `parent/name`, or `name` in the root.
pub(crate) fn join_name(parent: &str, name: &str) -> String {
    if parent.is_empty() {
        name.to_string()
    } else {
        format!("{parent}/{name}")
    }
}

/// `name` with `_{number}`: a file's before its extension (`photo_2.jpg`), a
/// folder's after its whole name (`Photos_2`). The part before the number is
/// cut between characters so the whole holds at most [`LOGICAL_NAME_MAX`]
/// bytes; an extension that leaves no room for it is numbered as part of the
/// name. `@upriv/shared` `numberedName` mirrors it.
pub fn numbered_name(name: &str, number: usize, folder: bool) -> String {
    let suffix = format!("_{number}");
    let dot = name.rfind('.').filter(|&dot| dot > 0 && !folder);
    if let Some(dot) = dot {
        let extension = &name[dot..];
        let room = LOGICAL_NAME_MAX.saturating_sub(suffix.len() + extension.len());
        let stem = utf8_prefix(&name[..dot], room);
        if !stem.is_empty() {
            return format!("{stem}{suffix}{extension}");
        }
    }
    let room = LOGICAL_NAME_MAX - suffix.len();
    format!("{}{suffix}", utf8_prefix(name, room))
}

/// `base`, or the first of its numbered names ([`numbered_name`]) that
/// `taken` does not hold.
pub(crate) fn first_free(base: &str, folder: bool, taken: impl Fn(&str) -> bool) -> String {
    if !taken(base) {
        return base.to_string();
    }
    let mut number = 2;
    loop {
        let candidate = numbered_name(base, number, folder);
        if !taken(&candidate) {
            return candidate;
        }
        number += 1;
    }
}

/// A free name in `parent` for `base`: a name of its siblings or one of
/// Upriv's ([`is_upriv_name`]) is taken.
fn free_name(index: &VaultIndex, parent: &str, base: &str, folder: bool) -> String {
    let upriv = |name: &str| is_upriv_name(&join_name(parent, name));
    // Index paths are canonical, so `parent/base` is taken exactly when a node
    // has that path: the siblings are listed only when it is.
    if index.find(&join_name(parent, base)).is_none() && !upriv(base) {
        return base.to_string();
    }
    let siblings = sibling_names(index, parent);
    first_free(base, folder, |name| siblings.contains(name) || upriv(name))
}

pub fn unique_file_name(index: &VaultIndex, parent: &str, base: &str) -> String {
    free_name(index, parent, base, false)
}

pub fn unique_folder_name(index: &VaultIndex, parent: &str, base: &str) -> String {
    free_name(index, parent, base, true)
}

/// `parent/name` after validating the new component (root parent is `""`).
pub fn child_logical_path(parent: &str, name: &str) -> Result<String> {
    validate_component(name)?;
    if parent.is_empty() {
        Ok(name.to_string())
    } else {
        validate_logical_path(parent)?;
        Ok(format!("{parent}/{name}"))
    }
}

/// Checks the name exactly as the index stores it. A name of only spaces is
/// empty, and one that is `.` or `..` around its spaces is refused too.
fn validate_component(name: &str) -> Result<()> {
    let bare = name.trim();
    if bare.is_empty() {
        return Err(UprivError::VaultStoreInvalid {
            path: PathBuf::from(name),
            detail: "empty name".into(),
        });
    }
    if name.len() > LOGICAL_NAME_MAX {
        return Err(UprivError::VaultStoreInvalid {
            path: PathBuf::from(name),
            detail: "name too long".into(),
        });
    }
    if bare == "."
        || bare == ".."
        || name.contains('/')
        || name.contains('\\')
        || name.contains('\0')
        || name
            .chars()
            .any(|c| r#"<>:"|?*"#.contains(c) || c.is_control())
    {
        return Err(UprivError::VaultStoreInvalid {
            path: PathBuf::from(name),
            detail: "invalid name".into(),
        });
    }
    Ok(())
}

pub fn mkdir_logical(index: &mut VaultIndex, logical_path: &str) -> Result<()> {
    validate_logical_path(logical_path)?;
    validate_component(file_name(logical_path))?;
    require_parent_dir(index, logical_path)?;
    if index.find(logical_path).is_some() {
        return Err(UprivError::VaultPathExists(logical_path.into()));
    }
    index.push(VaultNode::dir(logical_path));
    Ok(())
}

/// Create `parent/name` if missing. Intermediate parents must already exist.
pub fn ensure_folder(index: &mut VaultIndex, parent: &str, name: &str) -> Result<String> {
    validate_component(name)?;
    let path = if parent.is_empty() {
        name.to_string()
    } else {
        validate_logical_path(parent)?;
        format!("{parent}/{name}")
    };
    match index.find(&path) {
        Some(node) if node.is_dir() => Ok(path),
        Some(_) => Err(UprivError::VaultPathExists(path)),
        None => {
            mkdir_logical(index, &path)?;
            Ok(path)
        }
    }
}

fn has_descendant(index: &VaultIndex, path: &str) -> bool {
    let prefix = format!("{path}/");
    index
        .nodes()
        .iter()
        .any(|node| node.path.starts_with(&prefix))
}

fn path_occupied(index: &VaultIndex, path: &str) -> bool {
    index.find(path).is_some() || has_descendant(index, path)
}

/// Drop `logical_path` and everything under it from the index. Chunk blobs stay
/// on disk, and the seal that drops them lists them as released.
pub fn delete_logical_path(
    index: &mut VaultIndex,
    logical_path: &str,
) -> Result<Vec<RetiredFileChunks>> {
    validate_logical_path(logical_path)?;
    if index.find(logical_path).is_none() {
        return Err(UprivError::VaultPathNotFound(logical_path.into()));
    }
    let retired = index
        .remove_tree(logical_path)
        .iter()
        .filter_map(RetiredFileChunks::of)
        .collect();
    Ok(retired)
}

/// Remove an empty directory node. A file, or a directory that still has
/// children, is refused so FUSE `rmdir` can return `ENOTDIR` / `ENOTEMPTY`.
pub fn delete_empty_directory(index: &mut VaultIndex, logical_path: &str) -> Result<()> {
    validate_logical_path(logical_path)?;
    let node = index
        .find(logical_path)
        .ok_or_else(|| UprivError::VaultPathNotFound(logical_path.into()))?;
    if !node.is_dir() {
        return Err(UprivError::VaultStoreInvalid {
            path: PathBuf::from(logical_path),
            detail: "not a directory".into(),
        });
    }
    if has_descendant(index, logical_path) {
        return Err(UprivError::VaultStoreInvalid {
            path: PathBuf::from(logical_path),
            detail: "directory not empty".into(),
        });
    }
    index.remove(logical_path);
    Ok(())
}

fn remap_prefix(index: &mut VaultIndex, from: &str, to: &str) -> Result<()> {
    if path_occupied(index, to) {
        return Err(UprivError::VaultPathExists(to.into()));
    }
    index.move_tree(from, to, crate::time::unix_millis());
    Ok(())
}

pub fn rename_logical_path(index: &mut VaultIndex, from: &str, new_name: &str) -> Result<String> {
    let parent = parent_logical(from).unwrap_or("");
    relocate_logical_path(index, from, parent, new_name)
}

pub fn move_logical_path(index: &mut VaultIndex, from: &str, to_folder: &str) -> Result<String> {
    let name = file_name(from).to_string();
    relocate_logical_path(index, from, to_folder, &name)
}

/// Rename and/or reparent in one index mutation (single later `commit`).
pub fn relocate_logical_path(
    index: &mut VaultIndex,
    from: &str,
    to_folder: &str,
    new_name: &str,
) -> Result<String> {
    validate_logical_path(from)?;
    validate_component(new_name)?;
    let from_parent = parent_logical(from).unwrap_or("");
    let moving = to_folder != from_parent;
    if moving && !to_folder.is_empty() {
        validate_logical_path(to_folder)?;
        match index.find(to_folder) {
            Some(node) if node.is_dir() => {}
            Some(_) => {
                return Err(UprivError::VaultStoreInvalid {
                    path: PathBuf::from(to_folder),
                    detail: "destination is a file".into(),
                });
            }
            None => return Err(UprivError::VaultPathNotFound(to_folder.into())),
        }
    } else if !to_folder.is_empty() {
        validate_logical_path(to_folder)?;
    }
    if index.find(from).is_none() {
        return Err(UprivError::VaultPathNotFound(from.into()));
    }
    let to = if to_folder.is_empty() {
        new_name.to_string()
    } else {
        format!("{to_folder}/{new_name}")
    };
    if to == from {
        return Ok(to);
    }
    if to.starts_with(&format!("{from}/")) {
        return Err(UprivError::VaultStoreInvalid {
            path: PathBuf::from(from),
            detail: "cannot move a folder into itself".into(),
        });
    }
    remap_prefix(index, from, &to)?;
    Ok(to)
}

/// Like [`relocate_logical_path`], but replaces an existing file or empty
/// directory at the destination. A destination that still has children fails
/// with `directory not empty`. Returns the replaced file's blob, which the
/// seal that drops it lists as released.
pub fn relocate_replacing(
    index: &mut VaultIndex,
    from: &str,
    to_folder: &str,
    new_name: &str,
) -> Result<(String, Vec<RetiredFileChunks>)> {
    validate_logical_path(from)?;
    validate_component(new_name)?;
    let to = if to_folder.is_empty() {
        new_name.to_string()
    } else {
        format!("{to_folder}/{new_name}")
    };
    if to == from {
        return Ok((to, Vec::new()));
    }
    if has_descendant(index, &to) {
        return Err(UprivError::VaultStoreInvalid {
            path: PathBuf::from(&to),
            detail: "directory not empty".into(),
        });
    }
    let source_is_dir = index.find(from).is_some_and(|source| source.is_dir());
    let replaced = if let Some(node) = index.find(&to) {
        if node.is_dir() && !source_is_dir {
            return Err(UprivError::VaultStoreInvalid {
                path: PathBuf::from(&to),
                detail: "destination is a directory".into(),
            });
        }
        if !node.is_dir() && source_is_dir {
            return Err(UprivError::VaultStoreInvalid {
                path: PathBuf::from(&to),
                detail: "destination is a file".into(),
            });
        }
        Some(RetiredFileChunks::of(node))
    } else {
        None
    };
    if replaced.is_some() {
        index.remove(&to);
    }
    let path = relocate_logical_path(index, from, to_folder, new_name)?;
    let mut retired = Vec::new();
    if let Some(Some(chunks)) = replaced {
        retired.push(chunks);
    }
    Ok((path, retired))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{create_empty_store, flush_index, open_store, write_logical_file};
    use crate::test_support::FAST_KDF;

    const PW: &[u8] = b"tree-ops-password";

    #[test]
    fn reserved_paths_are_the_seed_the_layout_and_plaintext_names() {
        assert!(is_reserved_logical(".upriv-workspace.json"));
        assert!(is_reserved_logical("notes/.upriv-workspace.json"));
        assert!(is_reserved_logical("upriv-seed.txt"));
        assert!(!is_reserved_logical("notes/upriv-seed.txt"));
        assert!(is_reserved_logical(".upriv-plain"));
        assert!(is_reserved_logical("notes/.upriv-plain-tmp-1"));
        assert!(is_reserved_logical(".upriv-plain-x/inside.txt"));
        assert!(!is_reserved_logical("notes.txt"));
        assert!(!is_reserved_logical("notes/upriv-plain.txt"));
    }

    #[test]
    fn mkdir_rename_move_delete_round_trip() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(crate::paths::STORE_DIR_NAME);
        create_empty_store(&dir, PW, FAST_KDF).unwrap();
        let mut opened = open_store(&dir, PW).unwrap();
        mkdir_logical(&mut opened.index, "docs").unwrap();
        write_logical_file(&dir, &opened.keys, &mut opened.index, "docs/a.txt", b"hi").unwrap();
        let renamed = rename_logical_path(&mut opened.index, "docs/a.txt", "b.txt").unwrap();
        assert_eq!(renamed, "docs/b.txt");
        mkdir_logical(&mut opened.index, "other").unwrap();
        let moved = move_logical_path(&mut opened.index, "docs/b.txt", "other").unwrap();
        assert_eq!(moved, "other/b.txt");
        mkdir_logical(&mut opened.index, "inbox").unwrap();
        let relocated =
            relocate_logical_path(&mut opened.index, "other/b.txt", "inbox", "c.txt").unwrap();
        assert_eq!(relocated, "inbox/c.txt");
        assert!(opened.index.find("other/b.txt").is_none());
        flush_index(&dir, &mut opened).unwrap();
        delete_logical_path(&mut opened.index, "docs").unwrap();
        assert!(opened.index.find("docs").is_none());
        assert!(opened.index.find("inbox/c.txt").is_some());
        let listed = crate::store::list_folders(&opened.index, "vault", &["/".into()], None);
        let names: Vec<_> = listed[0]
            .children
            .as_ref()
            .unwrap()
            .iter()
            .map(|c| c.name.clone())
            .collect();
        assert_eq!(names, ["inbox", "other"]);
    }

    #[test]
    fn ui_path_round_trip() {
        assert_eq!(from_ui_path("/").unwrap(), "");
        assert_eq!(from_ui_path("/a/b").unwrap(), "a/b");
        assert_eq!(to_ui_path("a/b"), "/a/b");
        assert_eq!(from_ui_path("/a /b.txt ").unwrap(), "a /b.txt ");
        assert_eq!(from_ui_path("/ a").unwrap(), " a");
        assert!(from_ui_path("..").is_err());
    }

    fn refusal(name: &str) -> Option<String> {
        match validate_component(name) {
            Ok(()) => None,
            Err(UprivError::VaultStoreInvalid { detail, .. }) => Some(detail),
            Err(other) => panic!("unexpected error {other:?}"),
        }
    }

    #[test]
    fn a_name_is_checked_as_the_index_stores_it() {
        let longest = "a".repeat(LOGICAL_NAME_MAX);
        assert_eq!(refusal(&longest), None);
        let padded = format!("a{}", " ".repeat(LOGICAL_NAME_MAX));
        assert_eq!(refusal(&padded).as_deref(), Some("name too long"));
        // 85 characters of three bytes each fit; 86 do not.
        assert_eq!(refusal(&"名".repeat(85)), None);
        assert_eq!(refusal(&"名".repeat(86)).as_deref(), Some("name too long"));
        assert_eq!(refusal("   ").as_deref(), Some("empty name"));
        assert_eq!(refusal(".. ").as_deref(), Some("invalid name"));
        assert_eq!(refusal(" .").as_deref(), Some("invalid name"));
        assert_eq!(refusal("a\tb").as_deref(), Some("invalid name"));
        assert_eq!(refusal("  my notes "), None);
        assert_eq!(
            child_logical_path("docs", "  my notes ").unwrap(),
            "docs/  my notes "
        );
    }

    #[test]
    fn a_taken_name_takes_the_first_free_number_after_an_underscore() {
        let among = |names: &'static [&'static str]| move |name: &str| names.contains(&name);
        assert_eq!(
            first_free("photo.jpg", false, among(&["notes.md"])),
            "photo.jpg"
        );
        assert_eq!(
            first_free("photo.jpg", false, among(&["photo.jpg"])),
            "photo_2.jpg"
        );
        assert_eq!(
            first_free("photo.jpg", false, among(&["photo.jpg", "photo_2.jpg"])),
            "photo_3.jpg"
        );
        assert_eq!(
            first_free("v1.0", true, among(&["v1.0", "v1.0_2"])),
            "v1.0_3"
        );
    }

    #[test]
    fn upriv_s_own_names_are_taken_and_the_next_free_number_is_given() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(crate::paths::STORE_DIR_NAME);
        create_empty_store(&dir, PW, FAST_KDF).unwrap();
        let mut opened = open_store(&dir, PW).unwrap();
        mkdir_logical(&mut opened.index, "docs").unwrap();
        assert_eq!(
            unique_file_name(&opened.index, "", SEED_LOGICAL_PATH),
            "upriv-seed_2.txt"
        );
        assert_eq!(
            unique_file_name(&opened.index, "docs", SEED_LOGICAL_PATH),
            SEED_LOGICAL_PATH
        );
        assert_eq!(
            unique_file_name(&opened.index, "docs", INTERNAL_WORKSPACE_FILE),
            ".upriv-workspace_2.json"
        );
        assert_eq!(
            unique_folder_name(&opened.index, "", META_DIR),
            ".upriv-meta_2"
        );
        // A plain-text folder's name keeps its prefix whatever its number:
        // it comes back as it is, for the caller to refuse.
        assert_eq!(
            unique_file_name(&opened.index, "", ".upriv-plain-x"),
            ".upriv-plain-x"
        );
    }

    #[test]
    fn rename_keeps_working_when_parent_dir_node_is_missing() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join(crate::paths::STORE_DIR_NAME);
        create_empty_store(&dir, PW, FAST_KDF).unwrap();
        let mut opened = open_store(&dir, PW).unwrap();
        write_logical_file(&dir, &opened.keys, &mut opened.index, "docs/a.txt", b"hi").unwrap();
        assert!(opened.index.find("docs").is_none());
        let renamed = rename_logical_path(&mut opened.index, "docs/a.txt", "b.txt").unwrap();
        assert_eq!(renamed, "docs/b.txt");
        assert!(opened.index.find("docs/a.txt").is_none());
        assert!(opened.index.find("docs/b.txt").is_some());
        let missing = move_logical_path(&mut opened.index, "docs/b.txt", "nowhere");
        assert!(missing.is_err());
    }
}
