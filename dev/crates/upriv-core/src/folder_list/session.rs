//! A session preference only promotes a member of the current saved order.
//! Keep the saved order intact for fallback and for every settings writer.
use super::{Choice, DeviceGroup, DeviceGroups, FixedChoice, ListKind};
use crate::device::this_device;
use crate::paths::stored::as_saved_here;
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex, MutexGuard},
};

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(untagged)]
pub enum Member {
    Row(u32),
    Fixed(String),
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preference {
    pub choice: Member,
    pub order: Vec<Member>,
    pub path: Option<String>,
}

type Key = (PathBuf, ListKind, Option<String>);
static PICKS: LazyLock<Mutex<HashMap<Key, Preference>>> = LazyLock::new(Default::default);

fn picks() -> MutexGuard<'static, HashMap<Key, Preference>> {
    PICKS.lock().unwrap_or_else(|e| e.into_inner())
}

/// The pick of one list for this run. A row picked before its save is known by
/// the path the save gives it.
pub fn preference(
    root: &Path,
    kind: ListKind,
    vault: Option<&str>,
    set: Option<Preference>,
) -> Option<Preference> {
    let key = (root.to_owned(), kind, vault.map(str::to_owned));
    let mut picks = picks();
    if let Some(mut pick) = set {
        pick.path = pick.path.map(|path| as_saved_here(&path).unwrap_or(path));
        if pick.order.first() == Some(&pick.choice) {
            picks.remove(&key);
        } else if pick.order.contains(&pick.choice) {
            picks.insert(key.clone(), pick);
        }
    }
    picks.get(&key).cloned()
}

/// The picks of a vault's lists follow its id.
pub(crate) fn vault_renamed(root: &Path, from: &str, to: &str) {
    let mut picks = picks();
    for kind in [ListKind::Unlocked, ListKind::Backup] {
        let key = |id: &str| (root.to_owned(), kind, Some(id.to_owned()));
        match picks.remove(&key(from)) {
            Some(pick) => picks.insert(key(to), pick),
            None => picks.remove(&key(to)),
        };
    }
}

/// The picks of a vault that is gone go with it: a new vault may take its id.
pub(crate) fn vault_gone(root: &Path, vault: &str) {
    picks().retain(|(of, _, id), _| of != root || id.as_deref() != Some(vault));
}

/// Put the choice picked for this run first in `groups`, a copy of the list
/// in RAM. A device with no group follows the list's default order, and the
/// group it takes here is never saved.
pub(crate) fn prioritize<F: FixedChoice>(
    root: &Path,
    vault: Option<&str>,
    groups: &mut DeviceGroups<F>,
) {
    let Some(pick) = preference(root, F::LIST, vault, None) else {
        return;
    };
    let device = this_device();
    let Some(id) = &device.id else { return };
    let group = groups.here(device).cloned();
    let mut group = group.unwrap_or_else(|| DeviceGroup::for_device(device));
    let member = |choice: &Choice<F>| match choice {
        Choice::Row(n) => Member::Row(*n),
        Choice::Fixed(f) => Member::Fixed(f.as_str().into()),
    };
    if !group.order.iter().map(member).eq(pick.order) {
        return;
    }
    if let Member::Row(n) = pick.choice {
        if !group
            .rows
            .iter()
            .any(|r| r.number == n && Some(&r.path) == pick.path.as_ref())
        {
            return;
        }
    }
    if let Some(at) = group.order.iter().position(|c| member(c) == pick.choice) {
        group.order[..=at].rotate_right(1);
        groups.0.insert(id.clone(), group);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::folder_list::backup::VaultBackupChoice;
    use crate::folder_list::Row;

    const INHERIT: Choice<VaultBackupChoice> = Choice::Fixed(VaultBackupChoice::Inherit);
    const DEFAULT_PATH: Choice<VaultBackupChoice> = Choice::Fixed(VaultBackupChoice::DefaultPath);

    fn pick(choice: Member, order: &[Member], path: Option<&str>) -> Option<Preference> {
        Some(Preference {
            choice,
            order: order.to_vec(),
            path: path.map(str::to_owned),
        })
    }

    #[test]
    fn a_pick_is_followed_where_the_device_has_no_group() {
        let root = Path::new("/a-pick-with-no-group");
        let fixed = |choice: VaultBackupChoice| Member::Fixed(choice.as_str().into());
        let order = [
            fixed(VaultBackupChoice::Inherit),
            fixed(VaultBackupChoice::DefaultPath),
        ];
        let set = pick(order[1].clone(), &order, None);
        preference(root, ListKind::Backup, Some("notes"), set);
        let mut groups = DeviceGroups::<VaultBackupChoice>::default();
        prioritize(root, Some("notes"), &mut groups);
        assert_eq!(groups.order_here(this_device()), [DEFAULT_PATH, INHERIT]);
        let mut other = DeviceGroups::<VaultBackupChoice>::default();
        prioritize(root, Some("photos"), &mut other);
        assert!(other.is_empty());
    }

    /// The path of a pick is what the person typed, sent with the save that
    /// writes the row.
    #[test]
    fn a_pick_names_its_row_by_the_path_the_save_gives_it() {
        let root = Path::new("/a-pick-of-a-typed-path");
        let home = crate::paths::stored::account_home().unwrap();
        let mut group = DeviceGroup::<VaultBackupChoice>::for_device(this_device());
        group.rows = vec![Row {
            number: 1,
            name: String::new(),
            path: home.join("Backups").to_str().unwrap().to_owned(),
            id: None,
        }];
        group.order = vec![INHERIT, Choice::Row(1), DEFAULT_PATH];
        let order = [
            Member::Fixed("inherit".into()),
            Member::Row(1),
            Member::Fixed("default_path".into()),
        ];
        for typed in ["~/Backups", " ~/Backups/ "] {
            let mut groups = DeviceGroups::default();
            groups.set_here(group.clone());
            let set = pick(Member::Row(1), &order, Some(typed));
            preference(root, ListKind::Backup, Some("notes"), set);
            prioritize(root, Some("notes"), &mut groups);
            assert_eq!(groups.order_here(this_device())[0], Choice::Row(1));
        }
    }
}
