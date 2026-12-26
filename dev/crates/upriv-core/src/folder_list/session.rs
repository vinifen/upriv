//! A session preference only promotes a member of the current saved order.
//! Keep the saved order intact for fallback and for every settings writer.
use super::{Choice, DeviceGroups, FixedChoice, ListKind};
use crate::device::this_device;
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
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

pub fn preference(
    root: &Path,
    kind: ListKind,
    vault: Option<&str>,
    set: Option<Preference>,
) -> Option<Preference> {
    let key = (root.to_owned(), kind, vault.map(str::to_owned));
    let mut picks = PICKS.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(pick) = set {
        if pick.order.first() == Some(&pick.choice) {
            picks.remove(&key);
        } else if pick.order.contains(&pick.choice) {
            picks.insert(key.clone(), pick);
        }
    }
    picks.get(&key).cloned()
}

pub(crate) fn prioritize<F: FixedChoice>(
    root: &Path,
    vault: Option<&str>,
    groups: &mut DeviceGroups<F>,
) {
    let Some(pick) = preference(root, F::LIST, vault, None) else {
        return;
    };
    let Some(id) = &this_device().id else { return };
    let Some(group) = groups.0.get_mut(id) else {
        return;
    };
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
    }
}
