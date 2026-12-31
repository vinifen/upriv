//! `.upriv/vault_groups.toml` — optional vault organization registry.
//!
//! Groups are UI/list metadata only. Vault folders stay flat under `vaults/<id>/`.
//! The file is read with the reader of Upriv's settings files
//! ([`crate::settings::tolerant`]): a group whose id is no valid id, a second
//! group of an id already seen, and a vault entry that is no valid id are left
//! out, and a vault in two groups stays in the first. A file that cannot be
//! salvaged is quarantined, and the vaults show without groups until the person
//! makes them again; no file means no groups.
//! Missing group on mutate → [`UprivError::VaultGroupNotFound`]; a save that
//! cannot keep its input → [`UprivError::VaultGroupsInvalid`].
//!
//! The list also leaves out, in memory, vaults whose **directory** is gone.
//! Mutations keep them (collapse / rename / order must not drop assignments).

use crate::host_fs::HostFsQuery;
mod types;

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard};

use crate::error::{Result, UprivError};
use crate::paths::DataFolder;
use crate::settings::tolerant::{
    read_toml_or_quarantine, settings_file_text, FileKind, FileShape, Fixes, SETTINGS_FILE_WARNING,
};
use crate::settings::vault_settings::set_vault_hidden;

pub use types::{VaultGroup, VaultGroupsFile};

pub const VAULT_GROUPS_FILE_NAME: &str = "vault_groups.toml";

/// The first line of `vault_groups.toml`.
const GROUPS_TITLE: &str = "# Upriv vault groups of this data folder.";

/// The layout of `vault_groups.toml` this Upriv writes, and the highest it
/// reads.
pub(crate) const GROUPS_FORMAT_VERSION: u32 = 1;

impl FileShape for VaultGroupsFile {
    const FILE: FileKind = FileKind::Groups;
    const FORMAT_VERSION: u32 = GROUPS_FORMAT_VERSION;

    fn sanitize(&mut self, fixes: &mut Fixes) {
        let mut seen_groups = HashSet::new();
        let mut claimed = HashSet::new();
        self.groups.retain_mut(|group| {
            group.resolve_identity();
            if !crate::paths::slug_id_is_valid(&group.id) || !seen_groups.insert(group.id.clone()) {
                fixes.dropped("group.*");
                return false;
            }
            group.vaults.retain_mut(|vault_id| {
                *vault_id = vault_id.trim().to_string();
                let kept =
                    crate::paths::slug_id_is_valid(vault_id) && claimed.insert(vault_id.clone());
                if !kept {
                    fixes.dropped("group.*.vaults.*");
                }
                kept
            });
            let sort = normalize_vault_sort(&group.vault_sort).unwrap_or("order");
            if sort != group.vault_sort {
                group.vault_sort = sort.to_string();
                fixes.fixed("group.*.vault_sort");
            }
            let direction =
                normalize_vault_sort_direction(&group.vault_sort_direction).unwrap_or("asc");
            if direction != group.vault_sort_direction {
                group.vault_sort_direction = direction.to_string();
                fixes.fixed("group.*.vault_sort_direction");
            }
            true
        });
    }
}

/// Serializes load-modify-save mutations (UniFFI may dispatch RPCs concurrently).
static GROUPS_WRITE_LOCK: Mutex<()> = Mutex::new(());

fn lock_groups_write() -> MutexGuard<'static, ()> {
    GROUPS_WRITE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Absolute path to `.upriv/vault_groups.toml`.
pub fn vault_groups_path(root: &DataFolder) -> PathBuf {
    root.root().join(".upriv").join(VAULT_GROUPS_FILE_NAME)
}

fn groups_invalid(root: &DataFolder, detail: impl Into<String>) -> UprivError {
    UprivError::VaultGroupsInvalid {
        path: vault_groups_path(root),
        detail: detail.into(),
    }
}

fn require_upriv_dir(root: &DataFolder) -> Result<()> {
    let dir = root.root().join(".upriv");
    if !dir.host_is_dir() {
        return Err(UprivError::DataFolderNotFound(dir));
    }
    Ok(())
}

fn trim_vault_ids(ids: &[String]) -> Vec<String> {
    let mut out = Vec::with_capacity(ids.len());
    let mut seen = HashSet::new();
    for id in ids {
        let id = id.trim();
        if id.is_empty() {
            continue;
        }
        if seen.insert(id.to_string()) {
            out.push(id.to_string());
        }
    }
    out
}

fn require_assignable_vault(root: &DataFolder, vault_id: &str) -> Result<()> {
    let dir = root.vault_dir(vault_id)?;
    if !dir.host_is_dir() {
        return Err(UprivError::VaultNotFound(dir));
    }
    crate::settings::vault_settings::load_vault_settings(&dir)?;
    Ok(())
}

struct VaultHiddenRevert {
    dir: PathBuf,
    previous: bool,
}

fn unique_vault_ids(left: &[String], right: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for id in left.iter().chain(right.iter()) {
        if seen.insert(id.clone()) {
            out.push(id.clone());
        }
    }
    out
}

/// Load every existing member first so an invalid `vault_settings.toml` fails before any write.
fn plan_set_grouped_vaults_hidden(
    root: &DataFolder,
    vault_ids: &[String],
    hidden: bool,
) -> Result<Vec<(PathBuf, bool)>> {
    let mut planned = Vec::new();
    for vault_id in vault_ids {
        let dir = match root.vault_dir(vault_id) {
            Ok(dir) => dir,
            Err(_) => continue,
        };
        if !dir.host_is_dir() {
            continue;
        }
        let settings = crate::settings::vault_settings::load_vault_settings(&dir)?;
        if settings.vault.hidden != hidden {
            planned.push((dir, settings.vault.hidden));
        }
    }
    Ok(planned)
}

fn revert_vault_hidden(applied: &[VaultHiddenRevert]) {
    for entry in applied.iter().rev() {
        let _ = set_vault_hidden(&entry.dir, entry.previous);
    }
}

fn apply_vault_hidden_plan(
    plan: &[(PathBuf, bool)],
    hidden: bool,
) -> Result<Vec<VaultHiddenRevert>> {
    let mut applied = Vec::new();
    for (dir, previous) in plan {
        match set_vault_hidden(dir, hidden) {
            Ok(_) => applied.push(VaultHiddenRevert {
                dir: dir.clone(),
                previous: *previous,
            }),
            Err(error) => {
                revert_vault_hidden(&applied);
                return Err(error);
            }
        }
    }
    Ok(applied)
}

/// Cascade `[vault].hidden` on members. Skips missing dirs (orphans kept on
/// mutate). Invalid `vault_settings.toml` fails the op before any vault write.
fn set_grouped_vaults_hidden(
    root: &DataFolder,
    vault_ids: &[String],
    hidden: bool,
) -> Result<Vec<VaultHiddenRevert>> {
    let plan = plan_set_grouped_vaults_hidden(root, vault_ids, hidden)?;
    apply_vault_hidden_plan(&plan, hidden)
}

fn find_group_index(groups: &[VaultGroup], group_id: &str) -> Option<usize> {
    let id = group_id.trim();
    groups.iter().position(|g| g.id == id)
}

/// The groups the file holds, as the reader keeps them. A file that cannot
/// be salvaged is quarantined and reads as no groups.
fn read_groups(root: &DataFolder) -> Result<Vec<VaultGroup>> {
    Ok(
        read_toml_or_quarantine::<VaultGroupsFile>(&vault_groups_path(root), None)?
            .unwrap_or_default()
            .groups,
    )
}

/// The groups of the vault list: as the file holds them, without the vaults
/// whose **directory** is gone (in memory only). A vault whose `vault_settings.toml`
/// does not read still counts.
pub fn load_vault_groups(
    root: &DataFolder,
    known_vault_ids: &HashSet<String>,
) -> Result<Vec<VaultGroup>> {
    let mut groups = read_groups(root)?;
    for group in &mut groups {
        group
            .vaults
            .retain(|vault_id| known_vault_ids.contains(vault_id));
    }
    Ok(groups)
}

/// The groups a mutation starts from: every vault the file names, so a
/// change that is not about membership never drops one.
fn load_vault_groups_for_mutate(root: &DataFolder) -> Result<Vec<VaultGroup>> {
    read_groups(root)
}

/// The whole text of `vault_groups.toml`.
fn serialize_vault_groups(groups: &[VaultGroup]) -> Result<String> {
    let file = VaultGroupsFile {
        groups: groups.to_vec(),
    };
    let body = toml::to_string_pretty(&file).map_err(|error| {
        UprivError::Io(std::io::Error::other(format!(
            "serialize vault_groups.toml: {error}"
        )))
    })?;
    Ok(settings_file_text(
        GROUPS_TITLE,
        SETTINGS_FILE_WARNING,
        GROUPS_FORMAT_VERSION,
        &body,
    ))
}

fn prepare_groups_for_write(root: &DataFolder, groups: &[VaultGroup]) -> Result<Vec<VaultGroup>> {
    let path = vault_groups_path(root);
    let mut out = Vec::with_capacity(groups.len());
    let mut seen_ids = HashSet::new();
    let mut claimed = HashSet::new();

    for group in groups {
        let id = group.id.trim().to_string();
        let display_name = {
            let name = crate::paths::normalize_stored_name(&group.display_name);
            if name.is_empty() {
                id.clone()
            } else {
                name
            }
        };
        if !crate::paths::slug_id_is_valid(&id) {
            return Err(UprivError::VaultGroupsInvalid {
                path: path.clone(),
                detail: format!("invalid [[group]].id: {id}"),
            });
        }
        if !seen_ids.insert(id.clone()) {
            return Err(UprivError::VaultGroupsInvalid {
                path: path.clone(),
                detail: format!("duplicate [[group]].id: {id}"),
            });
        }
        let Some(sort) = normalize_vault_sort(&group.vault_sort) else {
            return Err(UprivError::VaultGroupsInvalid {
                path: path.clone(),
                detail: format!("invalid vault_sort: {}", group.vault_sort),
            });
        };
        let Some(direction) = normalize_vault_sort_direction(&group.vault_sort_direction) else {
            return Err(UprivError::VaultGroupsInvalid {
                path: path.clone(),
                detail: format!(
                    "invalid vault_sort_direction: {}",
                    group.vault_sort_direction
                ),
            });
        };
        let vaults = trim_vault_ids(&group.vaults);
        for vault_id in &vaults {
            if !claimed.insert(vault_id.clone()) {
                return Err(UprivError::VaultGroupsInvalid {
                    path: path.clone(),
                    detail: format!("vault already in a group: {vault_id}"),
                });
            }
        }
        out.push(VaultGroup {
            id,
            display_name,
            order: group.order,
            collapsed: group.collapsed,
            hidden: group.hidden,
            vaults,
            vault_sort: sort.to_string(),
            vault_sort_direction: direction.to_string(),
        });
    }
    Ok(out)
}

pub(super) fn clean_groups(root: &DataFolder) {
    let _guard = lock_groups_write();
    let path = vault_groups_path(root);
    crate::settings::tolerant::clean_toml(&path, None, |file: VaultGroupsFile, bytes| {
        let groups = prepare_groups_for_write(root, &file.groups)?;
        crate::paths::write_corrected(&path, bytes, &serialize_vault_groups(&groups)?)
    });
}

/// Atomic write via [`crate::paths::write_bytes_atomic_existing_parent`].
/// Never creates `.upriv/` (mid-session Case B must stay not-found).
fn save_vault_groups(root: &DataFolder, groups: &[VaultGroup]) -> Result<()> {
    require_upriv_dir(root)?;
    let prepared = prepare_groups_for_write(root, groups)?;
    let body = serialize_vault_groups(&prepared)?;
    crate::paths::write_bytes_atomic_existing_parent(&vault_groups_path(root), body.as_bytes())
}

/// Remap a vault id inside every group's `vaults` (deep rename).
pub fn remap_grouped_vault_id(root: &DataFolder, old_id: &str, new_id: &str) -> Result<()> {
    let _guard = lock_groups_write();
    require_upriv_dir(root)?;
    let old_id = old_id.trim();
    let new_id = new_id.trim();
    if old_id.is_empty() || new_id.is_empty() || old_id == new_id {
        return Ok(());
    }
    let mut groups = load_vault_groups_for_mutate(root)?;
    let mut changed = false;
    for group in &mut groups {
        for id in &mut group.vaults {
            if id == old_id {
                *id = new_id.to_string();
                changed = true;
            }
        }
    }
    if changed {
        save_vault_groups(root, &groups)?;
    }
    Ok(())
}

/// Drop `vault_id` from every group's `vaults` (delete / hide cleanup).
pub fn remove_vault_from_groups(root: &DataFolder, vault_id: &str) -> Result<()> {
    let _guard = lock_groups_write();
    require_upriv_dir(root)?;
    let vault_id = vault_id.trim();
    if vault_id.is_empty() {
        return Ok(());
    }
    let mut groups = load_vault_groups_for_mutate(root)?;
    let mut changed = false;
    for group in &mut groups {
        let before = group.vaults.len();
        group.vaults.retain(|id| id != vault_id);
        if group.vaults.len() != before {
            changed = true;
        }
    }
    if changed {
        save_vault_groups(root, &groups)?;
    }
    Ok(())
}

/// Ids a new vault, a rename, or a recovered folder may not take: every
/// [`known_vault_ids`], and the name of every entry in `upriv-backups/`
/// beside `.upriv` that is a vault id, so a vault never lands on another's
/// backups. A missing or unreadable `upriv-backups/` adds none.
pub fn taken_vault_ids(root: &DataFolder) -> Result<HashSet<String>> {
    let mut ids = known_vault_ids(root)?;
    ids.extend(backups_folder_ids(root));
    Ok(ids)
}

/// The names of the entries in `upriv-backups/` beside `.upriv` that are
/// vault ids, sorted: a folder of a vault's backups, or anything else that
/// holds its name.
pub fn backups_folder_ids(root: &DataFolder) -> Vec<String> {
    let Ok(entries) = crate::host_fs::read_dir(root.backups_folder()) else {
        return Vec::new();
    };
    let mut ids: Vec<String> = entries
        .filter_map(|entry| entry.ok())
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter(|name| crate::paths::slug_id_is_valid(name))
        .collect();
    ids.sort();
    ids
}

/// Known vault ids from scanning `vaults/*/`. A folder whose `vault_settings.toml`
/// does not read counts by its name, so one vault the disk cannot read takes
/// no group, rename, or import from the others.
pub fn known_vault_ids(root: &DataFolder) -> Result<HashSet<String>> {
    let vaults_dir = root.vaults_dir();
    let mut ids = HashSet::new();
    if !vaults_dir.host_is_dir() {
        return Ok(ids);
    }
    for entry in crate::host_fs::read_dir(&vaults_dir)? {
        let entry = entry?;
        if !entry.file_type()?.host_is_dir() {
            continue;
        }
        let dir = entry.path();
        let dir_name = dir
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        match crate::settings::vault_settings::load_vault_settings(&dir) {
            Ok(settings) => {
                ids.insert(settings.vault.id);
            }
            Err(_) => {
                if !dir_name.is_empty() && !crate::vault::vault_folder_is_free(&dir) {
                    ids.insert(dir_name);
                }
            }
        }
    }
    Ok(ids)
}

/// Test helper — production must use [`create_vault_group_with_sort`] so
/// `sibling_vaults_moved` is not discarded.
#[cfg(test)]
fn create_vault_group(
    root: &DataFolder,
    id: &str,
    display_name: &str,
    vaults: &[String],
) -> Result<VaultGroup> {
    Ok(create_vault_group_with_sort(root, id, display_name, vaults, None, None, false)?.group)
}

/// Create a group with an optional in-group vault sort: by `order`, ascending,
/// when none is given.
pub fn create_vault_group_with_sort(
    root: &DataFolder,
    id: &str,
    display_name: &str,
    vaults: &[String],
    vault_sort: Option<&str>,
    vault_sort_direction: Option<&str>,
    hidden: bool,
) -> Result<VaultGroupCreate> {
    let _guard = lock_groups_write();
    require_upriv_dir(root)?;
    let id = id.trim();
    let display_name = crate::paths::normalize_stored_name(display_name);
    if !crate::paths::slug_id_is_valid(id) {
        return Err(groups_invalid(root, format!("invalid group id: {id}")));
    }
    if display_name.is_empty() {
        return Err(groups_invalid(root, "id and display_name are required"));
    }
    if crate::paths::display_name_exceeds_limit(&display_name) {
        return Err(groups_invalid(
            root,
            format!(
                "display_name is too long (max {})",
                crate::paths::VAULT_NAME_MAX_LEN
            ),
        ));
    }
    let mut groups = load_vault_groups_for_mutate(root)?;
    if groups.iter().any(|g| g.id == id) {
        return Err(groups_invalid(root, format!("group already exists: {id}")));
    }
    let clean_grouped = trim_vault_ids(vaults);
    let vault_set: HashSet<&str> = clean_grouped.iter().map(|s| s.as_str()).collect();
    let mut sibling_vaults_moved = false;
    for group in &mut groups {
        let before = group.vaults.len();
        group.vaults.retain(|m| !vault_set.contains(m.as_str()));
        if group.vaults.len() != before {
            sibling_vaults_moved = true;
        }
    }
    for m in &clean_grouped {
        require_assignable_vault(root, m)?;
    }
    let sort = match vault_sort {
        Some(mode) => normalize_vault_sort(mode)
            .ok_or_else(|| groups_invalid(root, format!("invalid vault_sort: {mode}")))?
            .to_string(),
        None => "order".into(),
    };
    let direction = match vault_sort_direction {
        Some(value) => normalize_vault_sort_direction(value)
            .ok_or_else(|| groups_invalid(root, format!("invalid vault_sort_direction: {value}")))?
            .to_string(),
        None => "asc".into(),
    };
    let order = groups
        .iter()
        .map(|g| g.order)
        .max()
        .unwrap_or(0)
        .saturating_add(1)
        .max(groups.len() as i64 + 1);
    let applied = set_grouped_vaults_hidden(root, &clean_grouped, hidden)?;
    let group = VaultGroup {
        id: id.to_string(),
        display_name: display_name.clone(),
        order,
        collapsed: false,
        hidden,
        vaults: clean_grouped,
        vault_sort: sort,
        vault_sort_direction: direction,
    };
    groups.push(group.clone());
    if let Err(error) = save_vault_groups(root, &groups) {
        revert_vault_hidden(&applied);
        return Err(error);
    }
    Ok(VaultGroupCreate {
        group,
        sibling_vaults_moved,
    })
}

/// Delete group; vaults stay on disk. Returns removed group if found.
pub fn delete_vault_group(root: &DataFolder, group_id: &str) -> Result<Option<VaultGroup>> {
    let _guard = lock_groups_write();
    require_upriv_dir(root)?;
    let mut groups = load_vault_groups_for_mutate(root)?;
    let Some(idx) = find_group_index(&groups, group_id) else {
        return Ok(None);
    };
    let removed = groups.remove(idx);
    save_vault_groups(root, &groups)?;
    Ok(Some(removed))
}

fn normalize_vault_sort(mode: &str) -> Option<&'static str> {
    match mode.trim() {
        "order" => Some("order"),
        "name" => Some("name"),
        "state" => Some("state"),
        "last_accessed" => Some("last_accessed"),
        _ => None,
    }
}

fn normalize_vault_sort_direction(direction: &str) -> Option<&'static str> {
    match direction.trim() {
        "asc" => Some("asc"),
        "desc" => Some("desc"),
        _ => None,
    }
}

/// Result of [`create_vault_group_with_sort`]: the new group and whether siblings lost vaults.
#[derive(Debug, Clone)]
pub struct VaultGroupCreate {
    pub group: VaultGroup,
    /// True when creating with members removed those vaults from sibling groups.
    pub sibling_vaults_moved: bool,
}

/// Result of [`update_vault_group`]: the saved group and whether membership moved.
#[derive(Debug, Clone)]
pub struct VaultGroupUpdate {
    pub group: VaultGroup,
    /// True when this group's `vaults` changed, or exclusivity removed a
    /// vault from a sibling (assign / ungroup / picker).
    pub vaults_changed: bool,
    /// True when `hidden` flipped from false to true (log `vault_group_hidden`).
    pub hidden_became_true: bool,
}

/// Optional fields for [`update_vault_group`] (avoids an 8-arg clippy hit).
#[derive(Debug, Clone, Default)]
pub struct UpdateVaultGroupParams<'a> {
    pub display_name: Option<&'a str>,
    pub collapsed: Option<bool>,
    pub order: Option<i64>,
    pub vaults: Option<&'a [String]>,
    pub vault_sort: Option<&'a str>,
    pub vault_sort_direction: Option<&'a str>,
    pub hidden: Option<bool>,
}

/// Update display_name / collapsed / vaults / order / sort for one group.
pub fn update_vault_group(
    root: &DataFolder,
    group_id: &str,
    params: UpdateVaultGroupParams<'_>,
) -> Result<VaultGroupUpdate> {
    let _guard = lock_groups_write();
    update_vault_group_locked(root, group_id, params)
}

fn update_vault_group_locked(
    root: &DataFolder,
    group_id: &str,
    params: UpdateVaultGroupParams<'_>,
) -> Result<VaultGroupUpdate> {
    require_upriv_dir(root)?;
    let mut groups = load_vault_groups_for_mutate(root)?;
    let idx = find_group_index(&groups, group_id)
        .ok_or_else(|| UprivError::VaultGroupNotFound(group_id.trim().to_string()))?;
    let was_hidden = groups[idx].hidden;

    if let Some(name) = params.display_name {
        let name = crate::paths::normalize_stored_name(name);
        if name.is_empty() {
            return Err(groups_invalid(root, "display_name is empty"));
        }
        if crate::paths::display_name_exceeds_limit(&name) {
            return Err(groups_invalid(
                root,
                format!(
                    "display_name is too long (max {})",
                    crate::paths::VAULT_NAME_MAX_LEN
                ),
            ));
        }
        groups[idx].display_name = name;
    }
    if let Some(c) = params.collapsed {
        groups[idx].collapsed = c;
    }
    if let Some(o) = params.order {
        groups[idx].order = o;
    }
    if let Some(mode) = params.vault_sort {
        let Some(normalized) = normalize_vault_sort(mode) else {
            return Err(groups_invalid(root, format!("invalid vault_sort: {mode}")));
        };
        groups[idx].vault_sort = normalized.to_string();
    }
    if let Some(direction) = params.vault_sort_direction {
        let Some(normalized) = normalize_vault_sort_direction(direction) else {
            return Err(groups_invalid(
                root,
                format!("invalid vault_sort_direction: {direction}"),
            ));
        };
        groups[idx].vault_sort_direction = normalized.to_string();
    }
    let previous_members = groups[idx].vaults.clone();
    let mut vaults_changed = false;
    if let Some(vaults) = params.vaults {
        let clean = trim_vault_ids(vaults);
        let vault_set: HashSet<&str> = clean.iter().map(|s| s.as_str()).collect();
        for (i, group) in groups.iter_mut().enumerate() {
            if i == idx {
                continue;
            }
            let before = group.vaults.len();
            group.vaults.retain(|m| !vault_set.contains(m.as_str()));
            if group.vaults.len() != before {
                vaults_changed = true;
            }
        }
        // One already in the group stays, also when its files do not read.
        for m in clean.iter().filter(|m| !previous_members.contains(m)) {
            require_assignable_vault(root, m)?;
        }
        if groups[idx].vaults != clean {
            vaults_changed = true;
        }
        groups[idx].vaults = clean;
    }
    if let Some(hidden) = params.hidden {
        groups[idx].hidden = hidden;
    }
    let dest_hidden = groups[idx].hidden;
    let current_members = groups[idx].vaults.clone();
    // A group that turns hidden or visible takes every vault along; else only
    // the vaults entering it change.
    let following: Vec<String> = if dest_hidden != was_hidden {
        unique_vault_ids(&previous_members, &current_members)
    } else {
        current_members
            .iter()
            .filter(|id| !previous_members.contains(id))
            .cloned()
            .collect()
    };
    let applied = set_grouped_vaults_hidden(root, &following, dest_hidden)?;

    let updated = groups[idx].clone();
    let hidden_became_true = updated.hidden && !was_hidden;
    if let Err(error) = save_vault_groups(root, &groups) {
        revert_vault_hidden(&applied);
        return Err(error);
    }
    Ok(VaultGroupUpdate {
        group: updated,
        vaults_changed,
        hidden_became_true,
    })
}

/// Persist root-level `order` values for the listed groups (one round-trip).
pub fn reorder_vault_groups(
    root: &DataFolder,
    orders: &[(String, i64)],
) -> Result<Vec<VaultGroup>> {
    let _guard = lock_groups_write();
    require_upriv_dir(root)?;
    let mut groups = load_vault_groups_for_mutate(root)?;
    for (id, order) in orders {
        let idx = find_group_index(&groups, id)
            .ok_or_else(|| UprivError::VaultGroupNotFound(id.trim().to_string()))?;
        groups[idx].order = *order;
    }
    save_vault_groups(root, &groups)?;
    Ok(groups)
}

fn same_id_multiset(left: &[String], right: &[String]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    let mut a = left.to_vec();
    let mut b = right.to_vec();
    a.sort();
    b.sort();
    a == b
}

/// Permute a group's existing vaults. Rejects a different id set.
pub fn reorder_vault_group_vaults(
    root: &DataFolder,
    group_id: &str,
    ordered_vault_ids: &[String],
) -> Result<VaultGroup> {
    let _guard = lock_groups_write();
    require_upriv_dir(root)?;
    let mut groups = load_vault_groups_for_mutate(root)?;
    let idx = find_group_index(&groups, group_id)
        .ok_or_else(|| UprivError::VaultGroupNotFound(group_id.trim().to_string()))?;

    let current = trim_vault_ids(&groups[idx].vaults);
    let clean = trim_vault_ids(ordered_vault_ids);
    if !same_id_multiset(&current, &clean) {
        return Err(groups_invalid(
            root,
            "reorder vaults must be a permutation of current membership",
        ));
    }
    groups[idx].vaults = clean;
    let updated = groups[idx].clone();
    save_vault_groups(root, &groups)?;
    Ok(updated)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host_fs::HostFsQuery;
    use tempfile::TempDir;

    fn root_with_vaults(ids: &[&str]) -> (TempDir, DataFolder) {
        let tmp = TempDir::new().unwrap();
        let root_path = tmp.path().to_path_buf();
        crate::host_fs::create_dir_all(root_path.join(".upriv/vaults")).unwrap();
        for id in ids {
            let dir = root_path.join(".upriv/vaults").join(id);
            crate::host_fs::create_dir_all(&dir).unwrap();
            crate::host_fs::write(
                dir.join("vault_settings.toml"),
                format!("[vault]\nid = \"{id}\"\ndisplay_name = \"{id}\"\n"),
            )
            .unwrap();
        }
        let root = DataFolder::discover(&root_path).unwrap();
        (tmp, root)
    }

    #[test]
    fn entry_cleans_settings_groups_and_vaults_without_touching_clean_files() {
        let (_tmp, root) = root_with_vaults(&["notes", "clean", "other"]);
        for id in ["notes", "clean"] {
            std::fs::create_dir(root.vault_store_dir(id).unwrap()).unwrap();
        }
        let other = root.vault_settings_path("other").unwrap();
        std::fs::write(&other, "foo = 1").unwrap();
        let clean = root.vault_settings_path("clean").unwrap();
        let settings = crate::settings::vault_settings::default_recovered_settings(
            "clean".into(),
            "Clean".into(),
        );
        crate::settings::save_vault_settings(root.vault_dir("clean").unwrap(), &settings).unwrap();
        let before = std::fs::read(&clean).unwrap();
        let notes = root.vault_settings_path("notes").unwrap();
        let groups = vault_groups_path(&root);
        let app_settings = root.root().join(".upriv/app_settings.toml");
        let edited = "format_version = 1\njunk\n[ui]\ntheme = 'dark'\n[devices]\njunk";
        std::fs::write(&app_settings, edited).unwrap();
        std::fs::write(&notes, "[vault]\nid = 'notes'\n[deleting]x\njunk").unwrap();
        std::fs::write(&groups, "format_version = 0\ngroups = []\njunk").unwrap();
        crate::settings::clean_folder_settings(&root);
        for path in [&notes, &app_settings, &groups] {
            let text = std::fs::read_to_string(path).unwrap();
            assert!(!text.contains("junk"));
            assert!(text.contains("format_version = 1"));
        }
        assert!(std::fs::read_to_string(app_settings)
            .unwrap()
            .contains("dark"));
        assert!(std::fs::read_to_string(notes)
            .unwrap()
            .contains("[deleting]"));
        assert_eq!(std::fs::read(clean).unwrap(), before);
        assert_eq!(std::fs::read_to_string(other).unwrap(), "foo = 1");
    }

    /// Every entry of `upriv-backups/` named as a vault id takes that id, a
    /// folder or not; other names take none.
    #[test]
    fn the_names_beside_the_data_folder_that_are_ids_are_taken() {
        let (_tmp, root) = root_with_vaults(&["notes"]);
        let upriv_folder = root.backups_folder();
        std::fs::create_dir_all(upriv_folder.join("diary")).unwrap();
        std::fs::create_dir_all(upriv_folder.join("Not An Id")).unwrap();
        std::fs::write(upriv_folder.join("travel"), b"file").unwrap();
        assert_eq!(backups_folder_ids(&root), ["diary", "travel"]);
        let mut taken: Vec<String> = taken_vault_ids(&root).unwrap().into_iter().collect();
        taken.sort();
        assert_eq!(taken, ["diary", "notes", "travel"]);
    }

    fn disk_body(root: &DataFolder) -> String {
        crate::host_fs::read_to_string(vault_groups_path(root)).unwrap()
    }

    /// The groups `raw` holds, read as the file is read.
    fn parse(raw: &str) -> Vec<VaultGroup> {
        match crate::settings::tolerant::parse_toml::<VaultGroupsFile>(raw.as_bytes(), None)
            .unwrap()
        {
            crate::settings::tolerant::FileRead::Read(file) => file.groups,
            other => panic!("{raw}: {other:?}"),
        }
    }

    #[test]
    fn absent_file_is_empty() {
        let (_tmp, root) = root_with_vaults(&["a"]);
        let known = known_vault_ids(&root).unwrap();
        let loaded = load_vault_groups(&root, &known).unwrap();
        assert!(loaded.is_empty());
    }

    #[test]
    fn round_trip_create_and_load() {
        let (_tmp, root) = root_with_vaults(&["notes", "taxes"]);
        create_vault_group(&root, "work", "Work", &["notes".into(), "taxes".into()]).unwrap();
        let known = known_vault_ids(&root).unwrap();
        let loaded = load_vault_groups(&root, &known).unwrap();
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].vaults, vec!["notes", "taxes"]);
        let body = disk_body(&root);
        assert!(
            body.starts_with(&format!(
                "{GROUPS_TITLE}\n{SETTINGS_FILE_WARNING}\nformat_version = 1\n"
            )),
            "{body}"
        );
        assert!(body.contains("vaults = ["), "{body}");
        assert!(body.contains("vault_sort = "), "{body}");
    }

    #[test]
    fn group_display_name_stops_at_the_id_length() {
        let (_tmp, root) = root_with_vaults(&["notes"]);
        let max = crate::paths::VAULT_NAME_MAX_LEN;
        let ok = "a".repeat(max);
        create_vault_group(&root, &ok, &ok, &[]).unwrap();
        let long = "b".repeat(max + 1);
        assert!(create_vault_group(&root, "long", &long, &[]).is_err());
        assert!(update_vault_group(
            &root,
            &ok,
            UpdateVaultGroupParams {
                display_name: Some(&long),
                ..Default::default()
            },
        )
        .is_err());
    }

    #[test]
    fn writes_display_name_even_when_it_equals_id() {
        let (_tmp, root) = root_with_vaults(&["notes"]);
        create_vault_group(&root, "trasdf", "trasdf", &[]).unwrap();
        let body = disk_body(&root);
        assert!(body.contains("display_name = \"trasdf\""));
        let known = known_vault_ids(&root).unwrap();
        let loaded = load_vault_groups(&root, &known).unwrap();
        assert_eq!(loaded[0].id, "trasdf");
        assert_eq!(loaded[0].display_name, "trasdf");
    }

    #[test]
    fn keeps_display_name_when_it_differs_from_id() {
        let (_tmp, root) = root_with_vaults(&["notes"]);
        create_vault_group(&root, "test-2", "test", &[]).unwrap();
        let body = disk_body(&root);
        assert!(body.contains("display_name = \"test\""));
        let known = known_vault_ids(&root).unwrap();
        let loaded = load_vault_groups(&root, &known).unwrap();
        assert_eq!(loaded[0].id, "test-2");
        assert_eq!(loaded[0].display_name, "test");
    }

    #[test]
    fn collapses_internal_whitespace_in_display_name() {
        let (_tmp, root) = root_with_vaults(&["notes"]);
        create_vault_group(&root, "work", "Work    Notes", &[]).unwrap();
        let body = disk_body(&root);
        assert!(body.contains("display_name = \"Work Notes\""));
        let known = known_vault_ids(&root).unwrap();
        let loaded = load_vault_groups(&root, &known).unwrap();
        assert_eq!(loaded[0].display_name, "Work Notes");
    }

    #[test]
    fn load_fills_display_name_from_id_when_omitted() {
        let raw = r#"
[[group]]
id = "trasdf"
vaults = []
"#;
        assert_eq!(parse(raw)[0].display_name, "trasdf");
    }

    #[test]
    fn a_group_or_an_entry_that_cannot_be_used_is_left_out_and_the_rest_reads() {
        let raw = r#"
[[group]]
id = "Not An Id"

[[group]]
display_name = "No id"

[[group]]
id = "work"
order = "first"
vaults = ["notes", "Bad Id", 7, "taxes"]
vault_sort = "colour"

[[group]]
id = "work"
vaults = ["other"]

[[group]]
id = "home"
vaults = ["notes", "home-vault"]
"#;
        let groups = parse(raw);
        let ids: Vec<&str> = groups.iter().map(|group| group.id.as_str()).collect();
        assert_eq!(ids, ["work", "home"]);
        assert_eq!(
            groups[0].order, 0,
            "a value that does not read is its default"
        );
        assert_eq!(groups[0].vaults, ["notes", "taxes"]);
        assert_eq!(groups[0].vault_sort, "order");
        assert_eq!(
            groups[1].vaults,
            ["home-vault"],
            "a vault in two groups stays in the first"
        );
    }

    #[test]
    fn orphan_soft_dropped() {
        let (_tmp, root) = root_with_vaults(&["notes"]);
        let path = vault_groups_path(&root);
        crate::host_fs::write(
            &path,
            r#"
[[group]]
id = "work"
display_name = "Work"
vaults = ["notes", "gone"]
"#,
        )
        .unwrap();
        let known = known_vault_ids(&root).unwrap();
        let loaded = load_vault_groups(&root, &known).unwrap();
        assert_eq!(loaded[0].vaults, vec!["notes"]);
        assert!(
            disk_body(&root).contains("\"gone\""),
            "the list leaves it out in memory only"
        );
    }

    #[test]
    fn dual_assignment_dropped_on_load_rejected_on_save() {
        let (_tmp, root) = root_with_vaults(&["notes"]);
        crate::host_fs::write(
            vault_groups_path(&root),
            r#"
[[group]]
id = "a"
display_name = "A"
vaults = ["notes"]

[[group]]
id = "b"
display_name = "B"
vaults = ["notes"]
"#,
        )
        .unwrap();
        let known = known_vault_ids(&root).unwrap();
        let loaded = load_vault_groups(&root, &known).unwrap();
        assert_eq!(loaded[0].vaults, vec!["notes"]);
        assert!(loaded[1].vaults.is_empty());

        // The next save writes what the read kept.
        update_vault_group(
            &root,
            "a",
            UpdateVaultGroupParams {
                collapsed: Some(true),
                ..Default::default()
            },
        )
        .unwrap();
        let known = known_vault_ids(&root).unwrap();
        let after = load_vault_groups(&root, &known).unwrap();
        assert_eq!(after[0].vaults, vec!["notes"]);
        assert!(after[1].vaults.is_empty());
        assert_eq!(disk_body(&root).matches("\"notes\"").count(), 1);

        let err = save_vault_groups(
            &root,
            &[
                VaultGroup {
                    id: "a".into(),
                    display_name: "A".into(),
                    order: 1,
                    collapsed: false,
                    hidden: false,
                    vaults: vec!["notes".into()],
                    vault_sort: "order".into(),
                    vault_sort_direction: "asc".into(),
                },
                VaultGroup {
                    id: "b".into(),
                    display_name: "B".into(),
                    order: 2,
                    collapsed: false,
                    hidden: false,
                    vaults: vec!["notes".into()],
                    vault_sort: "order".into(),
                    vault_sort_direction: "asc".into(),
                },
            ],
        )
        .unwrap_err();
        assert!(matches!(err, UprivError::VaultGroupsInvalid { .. }));
    }

    #[test]
    fn collapse_does_not_drop_orphans_or_vaults_with_invalid_settings() {
        let (_tmp, root) = root_with_vaults(&["notes", "taxes"]);
        create_vault_group(&root, "work", "Work", &["notes".into(), "taxes".into()]).unwrap();
        crate::host_fs::remove_dir_all(root.vault_dir("taxes").unwrap()).unwrap();
        crate::host_fs::write(
            root.vault_dir("notes").unwrap().join("vault_settings.toml"),
            "not = [[[toml",
        )
        .unwrap();

        update_vault_group(
            &root,
            "work",
            UpdateVaultGroupParams {
                collapsed: Some(true),
                ..Default::default()
            },
        )
        .unwrap();
        let body = disk_body(&root);
        assert!(body.contains("notes"));
        assert!(body.contains("taxes"));
        assert!(body.contains("collapsed = true"));
    }

    #[test]
    fn known_vault_ids_keeps_a_folder_with_invalid_settings() {
        let (_tmp, root) = root_with_vaults(&["notes"]);
        crate::host_fs::write(
            root.vault_dir("notes").unwrap().join("vault_settings.toml"),
            "broken",
        )
        .unwrap();
        let known = known_vault_ids(&root).unwrap();
        assert!(known.contains("notes"));
    }

    #[test]
    fn save_missing_upriv_does_not_recreate() {
        let (_tmp, root) = root_with_vaults(&["notes"]);
        create_vault_group(&root, "work", "Work", &[]).unwrap();
        crate::host_fs::remove_dir_all(root.root().join(".upriv")).unwrap();
        let err = update_vault_group(
            &root,
            "work",
            UpdateVaultGroupParams {
                collapsed: Some(true),
                ..Default::default()
            },
        )
        .unwrap_err();
        assert!(matches!(err, UprivError::DataFolderNotFound(_)));
        assert!(!root.root().join(".upriv").host_exists());
    }

    #[test]
    fn a_folder_at_the_groups_path_is_an_io_error_and_stays() {
        let (_tmp, root) = root_with_vaults(&["notes"]);
        let path = vault_groups_path(&root);
        crate::host_fs::create_dir_all(&path).unwrap();
        let known = known_vault_ids(&root).unwrap();
        let err = load_vault_groups(&root, &known).unwrap_err();
        assert!(matches!(err, UprivError::Io(_)), "{err:?}");
        assert!(path.host_is_dir());
    }

    #[test]
    fn update_missing_group_is_not_found() {
        let (_tmp, root) = root_with_vaults(&["notes"]);
        let err = update_vault_group(
            &root,
            "missing",
            UpdateVaultGroupParams {
                collapsed: Some(true),
                ..Default::default()
            },
        )
        .unwrap_err();
        assert!(matches!(err, UprivError::VaultGroupNotFound(_)));
    }

    #[test]
    fn create_unknown_vault_vs_broken_settings() {
        let (_tmp, root) = root_with_vaults(&["notes"]);
        let err = create_vault_group(&root, "work", "Work", &["gone".into()]).unwrap_err();
        assert!(matches!(err, UprivError::VaultNotFound(_)));

        crate::host_fs::create_dir_all(root.vault_dir("broken").unwrap()).unwrap();
        crate::host_fs::write(
            root.vault_dir("broken")
                .unwrap()
                .join("vault_settings.toml"),
            "nope",
        )
        .unwrap();
        let err = create_vault_group(&root, "other", "Other", &["broken".into()]).unwrap_err();
        assert!(matches!(err, UprivError::VaultSettingsInvalid { .. }));
    }

    #[test]
    fn create_trims_membership_before_retain() {
        let (_tmp, root) = root_with_vaults(&["notes"]);
        create_vault_group(&root, "a", "A", &["notes".into()]).unwrap();
        create_vault_group(&root, "b", "B", &[" notes ".into()]).unwrap();
        let known = known_vault_ids(&root).unwrap();
        let loaded = load_vault_groups(&root, &known).unwrap();
        let a = loaded.iter().find(|g| g.id == "a").unwrap();
        let b = loaded.iter().find(|g| g.id == "b").unwrap();
        assert!(a.vaults.is_empty());
        assert_eq!(b.vaults, vec!["notes"]);
    }

    #[test]
    fn invalid_sort_rejected_on_save() {
        let (_tmp, root) = root_with_vaults(&["notes"]);
        let err = save_vault_groups(
            &root,
            &[VaultGroup {
                id: "work".into(),
                display_name: "Work".into(),
                order: 1,
                collapsed: false,
                hidden: false,
                vaults: vec![],
                vault_sort: "bogus".into(),
                vault_sort_direction: "asc".into(),
            }],
        )
        .unwrap_err();
        assert!(matches!(err, UprivError::VaultGroupsInvalid { .. }));
    }

    #[test]
    fn invalid_group_id_rejected() {
        let (_tmp, root) = root_with_vaults(&["notes"]);
        let err = create_vault_group(&root, "Foo Bar", "Work", &[]).unwrap_err();
        assert!(matches!(err, UprivError::VaultGroupsInvalid { .. }));
        let err = create_vault_group(&root, "CON", "Work", &[]).unwrap_err();
        assert!(matches!(err, UprivError::VaultGroupsInvalid { .. }));
    }

    #[test]
    fn lookup_trims_group_id() {
        let (_tmp, root) = root_with_vaults(&["notes"]);
        create_vault_group(&root, "work", "Work", &[]).unwrap();
        update_vault_group(
            &root,
            " work ",
            UpdateVaultGroupParams {
                collapsed: Some(true),
                ..Default::default()
            },
        )
        .unwrap();
        let known = known_vault_ids(&root).unwrap();
        let loaded = load_vault_groups(&root, &known).unwrap();
        assert!(loaded[0].collapsed);
    }

    #[test]
    fn reorder_rewrites_orders() {
        let (_tmp, root) = root_with_vaults(&["notes"]);
        create_vault_group(&root, "a", "A", &[]).unwrap();
        create_vault_group(&root, "b", "B", &[]).unwrap();
        reorder_vault_groups(&root, &[("b".into(), 1), ("a".into(), 5)]).unwrap();
        let known = known_vault_ids(&root).unwrap();
        let loaded = load_vault_groups(&root, &known).unwrap();
        let a = loaded.iter().find(|g| g.id == "a").unwrap();
        let b = loaded.iter().find(|g| g.id == "b").unwrap();
        assert_eq!(a.order, 5);
        assert_eq!(b.order, 1);
    }

    #[test]
    fn an_unknown_group_key_is_ignored_and_dropped_on_save() {
        let (_tmp, root) = root_with_vaults(&["notes"]);
        crate::host_fs::write(
            vault_groups_path(&root),
            "[[group]]\nid = \"work\"\ndisplay_name = \"Work\"\nvaults = [\"notes\"]\ncolor = \"red\"\n",
        )
        .unwrap();
        let known = known_vault_ids(&root).unwrap();
        let loaded = load_vault_groups(&root, &known).unwrap();
        assert_eq!(loaded[0].vaults, vec!["notes"]);
        assert!(disk_body(&root).contains("color"), "a read writes nothing");

        update_vault_group(
            &root,
            "work",
            UpdateVaultGroupParams {
                collapsed: Some(true),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(!disk_body(&root).contains("color"));
    }

    #[test]
    fn a_group_reads_its_vaults_and_their_sort() {
        let raw = r#"
[[group]]
id = "work"
display_name = "Work"
vaults = ["notes"]
vault_sort = "state"
vault_sort_direction = "asc"
"#;
        let parsed = parse(raw);
        assert_eq!(parsed[0].vaults, vec!["notes"]);
        assert_eq!(parsed[0].vault_sort, "state");
        assert_eq!(parsed[0].vault_sort_direction, "asc");
    }

    #[test]
    fn a_file_that_does_not_parse_is_quarantined_and_reads_as_no_groups() {
        let (_tmp, root) = root_with_vaults(&["a"]);
        let path = vault_groups_path(&root);
        crate::host_fs::write(&path, "broken [[[").unwrap();
        let known = known_vault_ids(&root).unwrap();
        assert!(load_vault_groups(&root, &known).unwrap().is_empty());
        assert!(!path.host_exists(), "no file is written for it");
        let aside: Vec<String> = crate::host_fs::read_dir(path.parent().unwrap())
            .unwrap()
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.starts_with("vault_groups.toml.corrupt."))
            .collect();
        assert_eq!(aside.len(), 1, "{aside:?}");
    }

    #[test]
    fn groups_a_newer_upriv_wrote_are_left_as_they_are_and_a_save_refuses() {
        let (_tmp, root) = root_with_vaults(&["notes"]);
        let path = vault_groups_path(&root);
        let newer = "format_version = 2\n[[group]]\nid = \"work\"\n";
        crate::host_fs::write(&path, newer).unwrap();
        let known = known_vault_ids(&root).unwrap();
        assert!(matches!(
            load_vault_groups(&root, &known),
            Err(UprivError::FileTooNew {
                file: crate::settings::tolerant::FileKind::Groups,
                format_version: 2
            })
        ));
        assert!(matches!(
            create_vault_group(&root, "home", "Home", &[]),
            Err(UprivError::FileTooNew { .. })
        ));
        assert_eq!(disk_body(&root), newer);
    }

    #[test]
    fn unique_tmp_not_fixed_name() {
        let (_tmp, root) = root_with_vaults(&["notes"]);
        create_vault_group(&root, "work", "Work", &[]).unwrap();
        let path = vault_groups_path(&root);
        let parent = path.parent().unwrap();
        let leftovers: Vec<_> = crate::host_fs::read_dir(parent)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy() == "vault_groups.toml.tmp")
            .collect();
        assert!(leftovers.is_empty());
    }

    #[test]
    fn create_respects_optional_sort() {
        let (_tmp, root) = root_with_vaults(&["notes"]);
        let created = create_vault_group_with_sort(
            &root,
            "work",
            "Work",
            &["notes".into()],
            Some("name"),
            Some("desc"),
            false,
        )
        .unwrap();
        assert_eq!(created.group.vault_sort, "name");
        assert_eq!(created.group.vault_sort_direction, "desc");
        assert!(!created.sibling_vaults_moved);
    }

    #[test]
    fn create_reports_sibling_vaults_moved() {
        let (_tmp, root) = root_with_vaults(&["notes"]);
        create_vault_group(&root, "work", "Work", &["notes".into()]).unwrap();
        let created = create_vault_group_with_sort(
            &root,
            "home",
            "Home",
            &["notes".into()],
            None,
            None,
            false,
        )
        .unwrap();
        assert!(created.sibling_vaults_moved);
        assert_eq!(created.group.vaults, vec!["notes"]);
    }

    /// A vault whose `vault_settings.toml` cannot be read, or that a newer Upriv
    /// wrote, keeps its place: the other vaults and the group itself change
    /// as if it were not there.
    #[test]
    fn a_vault_that_does_not_read_holds_no_other_change_of_its_group() {
        let (_tmp, root) = root_with_vaults(&["notes", "newer", "broken", "taxes"]);
        let members = ["notes", "newer", "broken"].map(String::from);
        for hidden in [false, true] {
            let id = if hidden { "secret" } else { "work" };
            create_vault_group_with_sort(&root, id, "Work", &members, None, None, hidden).unwrap();
            let newer = root.vault_settings_path("newer").unwrap();
            let newer_text = std::fs::read_to_string(&newer).unwrap();
            std::fs::write(&newer, format!("format_version = 99\n{newer_text}")).unwrap();
            // A folder in its place: every read of it is an I/O error.
            let broken = root.vault_settings_path("broken").unwrap();
            let broken_text = std::fs::read(&broken).unwrap();
            std::fs::remove_file(&broken).unwrap();
            std::fs::create_dir(&broken).unwrap();

            let known = known_vault_ids(&root).unwrap();
            assert!(["notes", "newer", "broken", "taxes"]
                .iter()
                .all(|id| known.contains(*id)));

            let update = |vaults: &[&str], name: &str| {
                let vaults: Vec<String> = vaults.iter().map(|id| id.to_string()).collect();
                update_vault_group(
                    &root,
                    id,
                    UpdateVaultGroupParams {
                        display_name: Some(name),
                        vaults: Some(&vaults),
                        ..Default::default()
                    },
                )
            };
            let added = update(&["notes", "newer", "broken", "taxes"], "Renamed").unwrap();
            assert_eq!(added.group.display_name, "Renamed");
            assert_eq!(added.group.vaults.len(), 4);
            let removed = update(&["newer", "broken"], "Renamed").unwrap();
            assert_eq!(removed.group.vaults, ["newer", "broken"]);
            // One that does not read still enters no group.
            update(&["broken"], "Renamed").unwrap();
            assert!(matches!(
                update(&["broken", "newer"], "Renamed"),
                Err(UprivError::FileTooNew { .. })
            ));

            std::fs::write(&newer, &newer_text).unwrap();
            std::fs::remove_dir(&broken).unwrap();
            std::fs::write(&broken, &broken_text).unwrap();
            delete_vault_group(&root, id).unwrap();
        }
    }

    /// A vault that other work holds is never written under it: hiding its
    /// group refuses at once and leaves every vault as it was.
    #[test]
    fn hiding_a_group_refuses_while_work_holds_one_of_its_vaults() {
        let (_tmp, root) = root_with_vaults(&["notes", "taxes"]);
        create_vault_group(&root, "work", "Work", &["notes".into(), "taxes".into()]).unwrap();
        let hide = || {
            update_vault_group(
                &root,
                "work",
                UpdateVaultGroupParams {
                    hidden: Some(true),
                    ..Default::default()
                },
            )
        };
        let hidden = |id: &str| {
            crate::settings::load_vault_settings(root.vault_dir(id).unwrap())
                .unwrap()
                .vault
                .hidden
        };
        let refused =
            crate::session::with_vault_dir_lock(&root.vault_dir("taxes").unwrap(), || {
                Ok(hide().map(|_| ()))
            })
            .unwrap();
        assert!(matches!(refused, Err(UprivError::VaultBusy)));
        assert!(!hidden("notes") && !hidden("taxes"));
        hide().unwrap();
        assert!(hidden("notes") && hidden("taxes"));
    }

    #[test]
    fn reorder_vaults_permutes_only() {
        let (_tmp, root) = root_with_vaults(&["notes", "taxes"]);
        create_vault_group(&root, "work", "Work", &["notes".into(), "taxes".into()]).unwrap();
        let group =
            reorder_vault_group_vaults(&root, "work", &["taxes".into(), "notes".into()]).unwrap();
        assert_eq!(group.vaults, vec!["taxes", "notes"]);

        let err = reorder_vault_group_vaults(&root, "work", &["notes".into()]).unwrap_err();
        assert!(matches!(err, UprivError::VaultGroupsInvalid { .. }));
    }

    #[test]
    fn update_reports_vaults_moved() {
        let (_tmp, root) = root_with_vaults(&["notes", "taxes"]);
        create_vault_group(&root, "work", "Work", &["notes".into()]).unwrap();
        create_vault_group(&root, "home", "Home", &[]).unwrap();

        let collapse = update_vault_group(
            &root,
            "work",
            UpdateVaultGroupParams {
                collapsed: Some(true),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(!collapse.vaults_changed);

        let assigned = update_vault_group(
            &root,
            "home",
            UpdateVaultGroupParams {
                vaults: Some(&["notes".into()][..]),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(assigned.vaults_changed);
        assert_eq!(assigned.group.vaults, vec!["notes"]);

        let known = known_vault_ids(&root).unwrap();
        let loaded = load_vault_groups(&root, &known).unwrap();
        let work = loaded.iter().find(|g| g.id == "work").unwrap();
        assert!(work.vaults.is_empty());

        let same = update_vault_group(
            &root,
            "home",
            UpdateVaultGroupParams {
                vaults: Some(&["notes".into()][..]),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(!same.vaults_changed);

        let ungrouped = update_vault_group(
            &root,
            "home",
            UpdateVaultGroupParams {
                vaults: Some(&[][..]),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(ungrouped.vaults_changed);
        assert!(ungrouped.group.vaults.is_empty());
    }

    fn vault_is_hidden(root: &DataFolder, id: &str) -> bool {
        crate::settings::vault_settings::load_vault_settings(root.vault_dir(id).unwrap())
            .unwrap()
            .vault
            .hidden
    }

    #[test]
    fn hiding_group_cascades_vault_hidden_and_unhide_restores() {
        let (_tmp, root) = root_with_vaults(&["notes", "taxes"]);
        create_vault_group(&root, "work", "Work", &["notes".into(), "taxes".into()]).unwrap();
        assert!(!vault_is_hidden(&root, "notes"));

        update_vault_group(
            &root,
            "work",
            UpdateVaultGroupParams {
                hidden: Some(true),
                ..Default::default()
            },
        )
        .unwrap();
        let known = known_vault_ids(&root).unwrap();
        let loaded = load_vault_groups(&root, &known).unwrap();
        assert!(loaded[0].hidden);
        assert!(vault_is_hidden(&root, "notes"));
        assert!(vault_is_hidden(&root, "taxes"));

        update_vault_group(
            &root,
            "work",
            UpdateVaultGroupParams {
                hidden: Some(false),
                ..Default::default()
            },
        )
        .unwrap();
        let loaded = load_vault_groups(&root, &known).unwrap();
        assert!(!loaded[0].hidden);
        assert!(!vault_is_hidden(&root, "notes"));
        assert!(!vault_is_hidden(&root, "taxes"));
    }

    #[test]
    fn assign_into_hidden_group_hides_vault() {
        let (_tmp, root) = root_with_vaults(&["notes", "taxes"]);
        create_vault_group_with_sort(&root, "work", "Work", &["notes".into()], None, None, true)
            .unwrap();
        assert!(vault_is_hidden(&root, "notes"));
        assert!(!vault_is_hidden(&root, "taxes"));

        update_vault_group(
            &root,
            "work",
            UpdateVaultGroupParams {
                vaults: Some(&["notes".into(), "taxes".into()][..]),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(vault_is_hidden(&root, "taxes"));
    }

    #[test]
    fn delete_hidden_group_leaves_vaults_hidden() {
        let (_tmp, root) = root_with_vaults(&["notes"]);
        create_vault_group_with_sort(&root, "work", "Work", &["notes".into()], None, None, true)
            .unwrap();
        delete_vault_group(&root, "work").unwrap();
        assert!(vault_is_hidden(&root, "notes"));
    }

    #[test]
    fn hiding_and_shrinking_membership_hides_removed_vaults() {
        let (_tmp, root) = root_with_vaults(&["notes", "taxes"]);
        create_vault_group(&root, "work", "Work", &["notes".into(), "taxes".into()]).unwrap();
        update_vault_group(
            &root,
            "work",
            UpdateVaultGroupParams {
                vaults: Some(&["notes".into()][..]),
                hidden: Some(true),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(vault_is_hidden(&root, "notes"));
        assert!(vault_is_hidden(&root, "taxes"));
        let known = known_vault_ids(&root).unwrap();
        let loaded = load_vault_groups(&root, &known).unwrap();
        assert_eq!(loaded[0].vaults, vec!["notes"]);
        assert!(loaded[0].hidden);
    }

    #[test]
    fn hiding_group_validates_members_before_writing_hidden() {
        let (_tmp, root) = root_with_vaults(&["notes", "taxes"]);
        create_vault_group(&root, "work", "Work", &["notes".into(), "taxes".into()]).unwrap();
        crate::host_fs::write(
            root.vault_dir("taxes").unwrap().join("vault_settings.toml"),
            "not = [[[toml",
        )
        .unwrap();
        let err = update_vault_group(
            &root,
            "work",
            UpdateVaultGroupParams {
                hidden: Some(true),
                ..Default::default()
            },
        )
        .unwrap_err();
        assert!(matches!(err, UprivError::VaultSettingsInvalid { .. }));
        assert!(!vault_is_hidden(&root, "notes"));
        let known = known_vault_ids(&root).unwrap();
        let loaded = load_vault_groups(&root, &known).unwrap();
        assert!(!loaded[0].hidden);
    }

    #[test]
    fn moving_vault_from_hidden_group_to_visible_unhides() {
        let (_tmp, root) = root_with_vaults(&["notes", "taxes"]);
        create_vault_group_with_sort(
            &root,
            "secret",
            "Secret",
            &["notes".into()],
            None,
            None,
            true,
        )
        .unwrap();
        create_vault_group(&root, "visible", "Visible", &[]).unwrap();
        update_vault_group(
            &root,
            "visible",
            UpdateVaultGroupParams {
                vaults: Some(&["notes".into()][..]),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(!vault_is_hidden(&root, "notes"));
        let known = known_vault_ids(&root).unwrap();
        let loaded = load_vault_groups(&root, &known).unwrap();
        let secret = loaded.iter().find(|g| g.id == "secret").unwrap();
        let visible = loaded.iter().find(|g| g.id == "visible").unwrap();
        assert!(secret.vaults.is_empty());
        assert_eq!(visible.vaults, vec!["notes"]);
    }

    #[test]
    fn create_visible_group_unhides_stolen_members() {
        let (_tmp, root) = root_with_vaults(&["notes"]);
        create_vault_group_with_sort(
            &root,
            "secret",
            "Secret",
            &["notes".into()],
            None,
            None,
            true,
        )
        .unwrap();
        create_vault_group(&root, "open", "Open", &["notes".into()]).unwrap();
        assert!(!vault_is_hidden(&root, "notes"));
    }

    #[test]
    fn hiding_a_group_keeps_a_vault_whose_row_path_does_not_validate() {
        let (_tmp, root) = root_with_vaults(&["notes", "taxes"]);
        create_vault_group(&root, "work", "Work", &["notes".into(), "taxes".into()]).unwrap();
        crate::host_fs::write(
            root.vault_dir("taxes").unwrap().join("vault_settings.toml"),
            "[vault]\nid = \"taxes\"\ndisplay_name = \"taxes\"\n[unlocked_folder.devices.3e301fc022fc5185e12822bc2a251f64]\nsystem = \"linux\"\norder = [1]\nnext_number = 2\n[[unlocked_folder.devices.3e301fc022fc5185e12822bc2a251f64.rows]]\nnumber = 1\npath = \"not/absolute\"\n",
        )
        .unwrap();
        update_vault_group(
            &root,
            "work",
            UpdateVaultGroupParams {
                hidden: Some(true),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(vault_hidden_raw(&root, "notes"));
        assert!(vault_hidden_raw(&root, "taxes"));
    }

    fn vault_hidden_raw(root: &DataFolder, id: &str) -> bool {
        crate::settings::vault_settings::load_vault_settings(root.vault_dir(id).unwrap())
            .unwrap()
            .vault
            .hidden
    }
}
