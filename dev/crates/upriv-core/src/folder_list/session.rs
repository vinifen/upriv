//! The choice the person made for this run goes before the saved order, and
//! lasts until Upriv closes, the person makes another or clears it, or its
//! row leaves the list. Every save of the list leaves it in place. The saved
//! order stays intact for fallback and for every settings writer.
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
#[serde(deny_unknown_fields)]
pub struct Pick {
    pub choice: Member,
    /// The path of the row it names, as the list saves it.
    pub path: Option<String>,
}

type Key = (PathBuf, ListKind, Option<String>);
static PICKS: LazyLock<Mutex<HashMap<Key, Pick>>> = LazyLock::new(Default::default);

fn picks() -> MutexGuard<'static, HashMap<Key, Pick>> {
    PICKS.lock().unwrap_or_else(|e| e.into_inner())
}

fn key(root: &Path, kind: ListKind, vault: Option<&str>) -> Key {
    (root.to_owned(), kind, vault.map(str::to_owned))
}

/// The pick of one list for this run. Only a row of the list with the same
/// number and path follows it ([`prioritize`]).
pub fn list_pick(root: &Path, kind: ListKind, vault: Option<&str>) -> Option<Pick> {
    picks().get(&key(root, kind, vault)).cloned()
}

/// Make `pick` the choice of one list for this run; with `None` the order
/// decides again. A row picked with the save that writes it is known by the
/// path that save gives it.
pub fn set_list_pick(root: &Path, kind: ListKind, vault: Option<&str>, pick: Option<Pick>) {
    let key = key(root, kind, vault);
    match pick {
        Some(Pick { choice, path }) => {
            let path = path.map(|path| as_saved_here(&path).unwrap_or(path));
            picks().insert(key, Pick { choice, path })
        }
        None => picks().remove(&key),
    };
}

/// The picks of a vault's lists follow its id.
pub(crate) fn vault_renamed(root: &Path, from: &str, to: &str) {
    let mut picks = picks();
    for kind in [ListKind::UnlockedFolder, ListKind::BackupFolder] {
        match picks.remove(&key(root, kind, Some(from))) {
            Some(pick) => picks.insert(key(root, kind, Some(to)), pick),
            None => picks.remove(&key(root, kind, Some(to))),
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
    let Some(pick) = list_pick(root, F::LIST, vault) else {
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
    const DEFAULT_CHOICE: Choice<VaultBackupChoice> = Choice::Fixed(VaultBackupChoice::Default);

    fn pick(root: &Path, choice: Member, path: Option<&str>) {
        let path = path.map(str::to_owned);
        let picked = Some(Pick { choice, path });
        set_list_pick(root, ListKind::BackupFolder, Some("notes"), picked);
    }

    fn row(number: u32, path: &str) -> Row {
        Row {
            number,
            name: String::new(),
            path: path.into(),
            id: None,
        }
    }

    /// The order the vault `notes` follows with `rows` and `order` saved here.
    fn followed(
        root: &Path,
        rows: Vec<Row>,
        order: Vec<Choice<VaultBackupChoice>>,
    ) -> Vec<Choice<VaultBackupChoice>> {
        let mut group = DeviceGroup::<VaultBackupChoice>::for_device(this_device());
        group.rows = rows;
        group.order = order;
        let mut groups = DeviceGroups::default();
        groups.set_here(group);
        prioritize(root, Some("notes"), &mut groups);
        groups.order_here(this_device())
    }

    #[test]
    fn a_pick_survives_every_save_while_its_row_is_in_the_list() {
        let root = Path::new("/a-pick-through-saves");
        let (one, two) = (|| row(1, "/one"), || row(2, "/two"));
        let (first, second, third) = (Choice::Row(1), Choice::Row(2), Choice::Row(3));
        pick(root, Member::Row(2), Some("/two"));
        assert_eq!(
            followed(root, vec![one(), two()], vec![first, INHERIT, second]),
            [second, first, INHERIT]
        );
        // Another order, then a new folder above it.
        assert_eq!(
            followed(root, vec![one(), two()], vec![INHERIT, second, first]),
            [second, INHERIT, first]
        );
        let three = vec![one(), two(), row(3, "/three")];
        assert_eq!(
            followed(root, three, vec![third, first, second, INHERIT]),
            [second, third, first, INHERIT]
        );
        // Another folder under its number, and its row gone.
        let (moved, order) = (vec![one(), row(2, "/else")], vec![first, second, INHERIT]);
        assert_eq!(followed(root, moved, order.clone()), order);
        assert_eq!(
            followed(root, vec![one()], vec![first, INHERIT]),
            [first, INHERIT]
        );
        set_list_pick(root, ListKind::BackupFolder, Some("notes"), None);
        assert_eq!(followed(root, vec![one(), two()], order.clone()), order);
    }

    #[test]
    fn a_pick_is_followed_where_the_device_has_no_group() {
        let root = Path::new("/a-pick-with-no-group");
        pick(root, Member::Fixed("default".into()), None);
        let mut groups = DeviceGroups::<VaultBackupChoice>::default();
        prioritize(root, Some("notes"), &mut groups);
        assert_eq!(groups.order_here(this_device()), [DEFAULT_CHOICE, INHERIT]);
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
        let backups = home.join("Backups");
        let saved = || vec![row(1, backups.to_str().unwrap())];
        for typed in ["~/Backups", " ~/Backups/ "] {
            pick(root, Member::Row(1), Some(typed));
            let order = vec![INHERIT, Choice::Row(1), DEFAULT_CHOICE];
            assert_eq!(followed(root, saved(), order)[0], Choice::Row(1));
        }
    }
}
