//! The model every folder list shares: device groups of numbered rows, the
//! order of each group's choices, and the changes a save carries. Pure: no
//! I/O.
//!
//! A list keeps one group per device under its feature's table. Its choices
//! are the rows and the fixed choices of that list, in the person's order:
//! Upriv uses the first one that works. The order is the person's alone, so
//! a folder that is away keeps its place and is used again once it is back.
//! A row's number is given when it is made and is never reused while its
//! group exists.
//!
//! A group is made the first time a device's list differs from the defaults
//! and stays until another device removes it (Remove device): deleting its
//! rows or putting the default order back keeps it. Removing it takes only
//! that list's setting for the device, which then uses the list's default.

use std::collections::BTreeMap;
use std::fmt;

use serde::de::{self, Visitor};
use serde::{Deserialize, Deserializer, Serialize, Serializer};

use super::chain::ChoiceName;
use super::folder_file::is_folder_id;
use super::path_rules::{path_issue, same_path, ListKind};
use crate::device::{this_device, DeviceId, DeviceSystem, ThisDevice};
use crate::error::{Result, UprivError};
use crate::settings::tolerant::Fixes;

/// Longest row name, in characters.
pub const ROW_NAME_MAX_CHARS: usize = 80;

/// The fixed choices of one list. Each list has its own enum.
pub trait FixedChoice: Copy + Eq + fmt::Debug + Send + Sync + 'static {
    /// Which paths the list's rows may hold.
    const LIST: ListKind;
    /// The list's fixed choices, in the order they take after the rows.
    const ALL: &'static [Self];

    /// A choice the order may leave out, so it is never used. Every other
    /// fixed choice always has a place in the order.
    fn optional(self) -> bool {
        false
    }

    fn as_str(self) -> &'static str;

    fn parse(text: &str) -> Option<Self> {
        Self::ALL
            .iter()
            .copied()
            .find(|choice| choice.as_str() == text)
    }
}

/// One choice of a list: a row by number, or a fixed choice. Stored as the
/// row number or the fixed choice's name.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Choice<F> {
    Fixed(F),
    Row(u32),
}

impl<F: FixedChoice> Serialize for Choice<F> {
    fn serialize<S: Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        match self {
            Self::Fixed(choice) => serializer.serialize_str(choice.as_str()),
            Self::Row(number) => serializer.serialize_u32(*number),
        }
    }
}

impl<'de, F: FixedChoice> Deserialize<'de> for Choice<F> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> std::result::Result<Self, D::Error> {
        struct ChoiceVisitor<F>(std::marker::PhantomData<F>);

        impl<F: FixedChoice> Visitor<'_> for ChoiceVisitor<F> {
            type Value = Choice<F>;

            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("a row number or the name of a fixed choice")
            }

            fn visit_u64<E: de::Error>(self, value: u64) -> std::result::Result<Self::Value, E> {
                u32::try_from(value)
                    .ok()
                    .filter(|number| *number > 0)
                    .map(Choice::Row)
                    .ok_or_else(|| E::custom(format!("{value} is not a row number")))
            }

            fn visit_i64<E: de::Error>(self, value: i64) -> std::result::Result<Self::Value, E> {
                u64::try_from(value)
                    .map_err(|_| E::custom(format!("{value} is not a row number")))
                    .and_then(|value| self.visit_u64(value))
            }

            fn visit_str<E: de::Error>(self, value: &str) -> std::result::Result<Self::Value, E> {
                F::parse(value)
                    .map(Choice::Fixed)
                    .ok_or_else(|| E::custom(format!("{value} is not a choice of this list")))
            }
        }

        deserializer.deserialize_any(ChoiceVisitor(std::marker::PhantomData))
    }
}

/// `order` with every choice of the list in its place: the first of each
/// choice it names, then every row it does not name after its last row (at
/// the top when it names none), then every fixed choice that always has a
/// place at the end. A row that is not in `rows` goes.
///
/// The cases are shared with TypeScript (`list-order-cases.json`).
fn settled_order<F: FixedChoice>(order: &[Choice<F>], rows: &[Row]) -> Vec<Choice<F>> {
    let mut settled: Vec<Choice<F>> = Vec::new();
    for choice in order {
        let known = match choice {
            Choice::Row(number) => rows.iter().any(|row| row.number == *number),
            Choice::Fixed(_) => true,
        };
        if known && !settled.contains(choice) {
            settled.push(*choice);
        }
    }
    let unplaced: Vec<Choice<F>> = rows
        .iter()
        .map(|row| Choice::Row(row.number))
        .filter(|row| !settled.contains(row))
        .collect();
    let after_the_rows = settled
        .iter()
        .rposition(|choice| matches!(choice, Choice::Row(_)))
        .map_or(0, |last| last + 1);
    settled.splice(after_the_rows..after_the_rows, unplaced);
    for fixed in F::ALL {
        let fixed = Choice::Fixed(*fixed);
        if !settled.contains(&fixed) && !matches!(fixed, Choice::Fixed(choice) if choice.optional())
        {
            settled.push(fixed);
        }
    }
    settled
}

/// A folder the person added to a device group. A row read from a file
/// without a number takes the next free one ([`DeviceGroups::sanitize`]).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Row {
    #[serde(default)]
    pub number: u32,
    #[serde(default)]
    pub name: String,
    pub path: String,
    /// The ID of the folder Upriv made in it ([`super::folder_file`]), kept
    /// from its first use: it finds the folder again when its drive has
    /// another letter or mount point. Core's alone: a save never sets it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
}

impl Row {
    pub(crate) fn usable(&self, device: &ThisDevice, kind: ListKind) -> bool {
        crate::paths::stored::marker(device.system, self.path.trim()).is_none()
            && path_issue(device.system, kind, &self.path).is_none()
    }
}

/// A row as its list holds it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlacedRow {
    pub row: Row,
    /// Its place in the order the list saves, from 1.
    pub place: u32,
}

impl PlacedRow {
    /// `row` for its folder alone, apart from any order.
    pub fn unplaced(row: Row) -> Self {
        Self { row, place: 0 }
    }
}

/// A row of this device's, in the app's list of a feature or in a vault's own.
/// Each list numbers its own rows.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ListedRow<'a> {
    App(&'a PlacedRow),
    Vault(&'a PlacedRow),
}

const APP_ROW_KEY: &str = "app-";
const VAULT_ROW_KEY: &str = "vault-";

impl<'a> ListedRow<'a> {
    fn placed(self) -> &'a PlacedRow {
        match self {
            Self::App(row) | Self::Vault(row) => row,
        }
    }

    pub fn row(self) -> &'a Row {
        &self.placed().row
    }

    /// The row as the UI names it.
    pub fn choice_name(self) -> ChoiceName {
        ChoiceName::of_row(self.placed())
    }

    /// Names the row across the two lists: in a record ([`super::StandIn`]),
    /// and in the key of a zip in a folder no record names.
    pub fn key(self) -> String {
        match self {
            Self::App(PlacedRow { row, .. }) => format!("{APP_ROW_KEY}{}", row.number),
            Self::Vault(PlacedRow { row, .. }) => format!("{VAULT_ROW_KEY}{}", row.number),
        }
    }

    /// Whether `key` is one [`Self::key`] gives.
    pub fn is_key(key: &str) -> bool {
        key.strip_prefix(APP_ROW_KEY)
            .or_else(|| key.strip_prefix(VAULT_ROW_KEY))
            .is_some_and(|number| number.parse::<u32>().is_ok_and(|n| n.to_string() == number))
    }
}

/// What one list keeps for one device. A group read from a file without its
/// `next_number` takes one above its rows ([`DeviceGroups::sanitize`]).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    deny_unknown_fields,
    bound(serialize = "F: FixedChoice", deserialize = "F: FixedChoice")
)]
pub struct DeviceGroup<F: FixedChoice> {
    /// Public invalidator. Only the sealed index can grant trust.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub membership: Option<uuid::Uuid>,
    pub system: DeviceSystem,
    /// Every choice this device may use, first to last. A list read from a
    /// file or changed by a save holds each of its rows once, and each fixed
    /// choice that always has a place ([`DeviceGroup::settle`]).
    #[serde(default)]
    pub order: Vec<Choice<F>>,
    /// The choice this run uses before the order, in a copy of the list in
    /// RAM ([`super::session::prioritize`]). The order keeps every place.
    #[serde(skip)]
    pub(crate) first: Option<Choice<F>>,
    #[serde(default)]
    pub next_number: u32,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub rows: Vec<Row>,
}

impl<F: FixedChoice> DeviceGroup<F> {
    /// A group of this device with nothing in it yet.
    pub fn for_device(device: &ThisDevice) -> Self {
        Self {
            membership: (F::LIST != ListKind::DataFolder).then(uuid::Uuid::new_v4),
            system: device.system,
            order: settled_order(&[], &[]),
            first: None,
            next_number: 1,
            rows: Vec::new(),
        }
    }

    /// Give every choice its place in the order, and keep the rows in it.
    fn settle(&mut self) {
        self.order = settled_order(&self.order, &self.rows);
        let order = &self.order;
        self.rows
            .sort_by_key(|row| order.iter().position(|c| *c == Choice::Row(row.number)));
    }

    /// This device's group with a row for each of `folders`, first to last,
    /// above the fixed choices.
    #[cfg(test)]
    pub(crate) fn with_rows(folders: &[&std::path::Path]) -> Self {
        let mut group = Self::for_device(this_device());
        group.rows = (1..)
            .zip(folders)
            .map(|(number, folder)| Row {
                number,
                name: String::new(),
                path: crate::host_fs::path_text(folder),
                id: None,
            })
            .collect();
        group.next_number = folders.len() as u32 + 1;
        group.settle();
        group
    }

    /// This group with `choice` first, as Use always puts it.
    #[cfg(test)]
    pub(crate) fn with_first(mut self, choice: Choice<F>) -> Self {
        self.order.retain(|other| *other != choice);
        self.order.insert(0, choice);
        self.settle();
        self
    }

    pub fn row(&self, number: u32) -> Option<&Row> {
        self.rows.iter().find(|row| row.number == number)
    }

    /// The choices this run uses, first to last.
    fn order_now(&self) -> Vec<Choice<F>> {
        let mut order = self.order.clone();
        if let Some(at) = order.iter().position(|choice| Some(*choice) == self.first) {
            order[..=at].rotate_right(1);
        }
        order
    }

    /// A group holds something while it has rows or another order than the
    /// list's default. A group is made only to hold something.
    pub fn holds_something(&self) -> bool {
        !self.rows.is_empty() || self.order != settled_order(&[], &[])
    }
}

/// One list's device groups, keyed by device ID.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    transparent,
    bound(serialize = "F: FixedChoice", deserialize = "F: FixedChoice")
)]
pub struct DeviceGroups<F: FixedChoice>(pub BTreeMap<DeviceId, DeviceGroup<F>>);

impl<F: FixedChoice> Default for DeviceGroups<F> {
    fn default() -> Self {
        Self(BTreeMap::new())
    }
}

impl<F: FixedChoice> DeviceGroups<F> {
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub fn group(&self, id: &DeviceId) -> Option<&DeviceGroup<F>> {
        self.0.get(id)
    }

    /// This device's group, or `None` for an unknown device or one with no group.
    pub fn here(&self, device: &ThisDevice) -> Option<&DeviceGroup<F>> {
        self.group(device.id.as_ref()?)
    }

    /// This device's rows, top first.
    pub fn rows_here(&self, device: &ThisDevice) -> &[Row] {
        self.here(device).map_or(&[], |group| group.rows.as_slice())
    }

    /// This device's row `number`.
    pub fn row_here(&self, device: &ThisDevice, number: u32) -> Option<&Row> {
        self.here(device)?.row(number)
    }

    /// This device's row `number`, with its place.
    pub fn placed_here(&self, device: &ThisDevice, number: u32) -> Option<PlacedRow> {
        let group = self.here(device)?;
        let above = |choice: &&Choice<F>| **choice != Choice::Row(number);
        Some(PlacedRow {
            row: group.row(number)?.clone(),
            place: group.order.iter().take_while(above).count() as u32 + 1,
        })
    }

    /// The choices this device may use, first to last: its group's order, or
    /// the list's default.
    pub fn order_here(&self, device: &ThisDevice) -> Vec<Choice<F>> {
        self.here(device)
            .map_or_else(|| settled_order(&[], &[]), DeviceGroup::order_now)
    }

    /// Put `choice` at the top of this device's order, as Use always does,
    /// making the group when it has none.
    #[cfg(test)]
    pub(crate) fn use_always_here(&mut self, device: &ThisDevice, choice: Choice<F>) {
        let group = self.here(device).cloned();
        let group = group.unwrap_or_else(|| DeviceGroup::for_device(device));
        let id = device.id.clone().expect("tests need the device's ID");
        self.0.insert(id, group.with_first(choice));
    }

    /// Make `group` this device's.
    #[cfg(test)]
    pub(crate) fn set_here(&mut self, group: DeviceGroup<F>) {
        let id = this_device()
            .id
            .clone()
            .expect("tests need this device's ID");
        self.0.insert(id, group);
    }

    /// This device's row `number`, to change it.
    pub(crate) fn row_here_mut(&mut self, device: &ThisDevice, number: u32) -> Option<&mut Row> {
        let group = self.0.get_mut(device.id.as_ref()?)?;
        group.rows.iter_mut().find(|row| row.number == number)
    }

    /// The groups of the other devices.
    pub fn others<'a>(
        &'a self,
        device: &'a ThisDevice,
    ) -> impl Iterator<Item = (&'a DeviceId, &'a DeviceGroup<F>)> + 'a {
        self.0
            .iter()
            .filter(move |(id, _)| device.id.as_ref() != Some(*id))
    }

    pub(crate) fn store_paths(&mut self) -> Result<()> {
        let device = crate::device::this_device();
        if let Some(group) = device
            .id
            .as_ref()
            .and_then(|id| self.0.get_mut(id))
            .filter(|g| g.system == device.system)
        {
            for row in &mut group.rows {
                row.path = crate::paths::stored::stored_here(row.path.trim())?;
            }
        }
        Ok(())
    }

    /// Fix a list read from a file, whose table is `field` there: a row
    /// number that is zero or used again takes the next free number, a name is
    /// cleaned ([`row_name`]), every choice takes its place in
    /// the order, and the next number rises above every row. A path the rules
    /// refuse stays: its row shows the problem.
    pub fn sanitize(&mut self, field: &str, fixes: &mut Fixes) {
        let device = crate::device::this_device();
        for (id, group) in &mut self.0 {
            if F::LIST != ListKind::DataFolder && group.membership.is_none() {
                group.membership = Some(uuid::Uuid::new_v4());
                fixes.fixed(&format!("{field}.*.membership"));
            }
            if Some(id) == device.id.as_ref() && group.system == device.system {
                for row in &mut group.rows {
                    let text = row.path.trim();
                    if crate::paths::stored::stored_here(text).is_ok_and(|s| s != text) {
                        fixes.fixed(&format!("{field}.*.rows.*.path"));
                    }
                    if let Some(expanded) = crate::paths::stored::expand_here(text) {
                        row.path = expanded;
                    }
                }
            }
            // A manually edited counter can leave no space even to repair
            // duplicates. Compact that group only, keeping its order.
            let highest = highest_number(&group.rows);
            let remaining = u32::MAX - highest.max(group.next_number);
            if remaining as usize <= group.rows.len().saturating_add(1) {
                group.order = std::mem::take(&mut group.order)
                    .into_iter()
                    .filter_map(|choice| match choice {
                        Choice::Row(number) => group
                            .rows
                            .iter()
                            .position(|row| row.number == number)
                            .map(|index| Choice::Row(index as u32 + 1)),
                        fixed => Some(fixed),
                    })
                    .collect();
                for (index, row) in group.rows.iter_mut().enumerate() {
                    row.number = index as u32 + 1;
                }
                group.next_number = group.rows.len() as u32 + 1;
                fixes.fixed(&format!("{field}.*.next_number"));
            }
            let mut used = std::collections::BTreeSet::new();
            let mut next = group.next_number.max(highest_number(&group.rows) + 1);
            for row in &mut group.rows {
                if row.number == 0 || !used.insert(row.number) {
                    row.number = next;
                    used.insert(next);
                    next += 1;
                    fixes.fixed(&format!("{field}.*.rows.*.number"));
                }
                let name = row_name(&row.name);
                if name != row.name.trim() {
                    row.name = name;
                    fixes.fixed(&format!("{field}.*.rows.*.name"));
                }
                if row.id.as_deref().is_some_and(|id| !is_folder_id(id)) {
                    row.id = None;
                    fixes.fixed(&format!("{field}.*.rows.*.id"));
                }
            }
            group.next_number = next;
            let read = group.order.clone();
            group.settle();
            if !read.is_empty() && read != group.order {
                fixes.fixed(&format!("{field}.*.order"));
            }
        }
    }
}

/// Before the typed read of a file whose device groups sit in the table at
/// `field` (dotted from the top): this device's group whose `system` does not
/// read takes this device's system; another device's group whose `system`
/// does not read is left out, since its paths cannot be checked.
pub(crate) fn prepare_groups(tree: &mut toml::Table, field: &str, fixes: &mut Fixes) {
    let mut node = Some(tree);
    for part in field.split('.') {
        node = node
            .and_then(|table| table.get_mut(part))
            .and_then(toml::Value::as_table_mut);
    }
    let Some(groups) = node else {
        return;
    };
    let here = this_device();
    let mut left_out = Vec::new();
    for (key, group) in groups.iter_mut() {
        let Some(group) = group.as_table_mut() else {
            continue;
        };
        let reads = group
            .get("system")
            .cloned()
            .is_some_and(|system| system.try_into::<DeviceSystem>().is_ok());
        if reads {
            continue;
        }
        if here.id.as_ref().is_some_and(|id| id.as_str() == key) {
            group.insert(
                "system".into(),
                toml::Value::String(here.system.as_str().into()),
            );
            fixes.fixed(&format!("{field}.*.system"));
        } else {
            left_out.push(key.clone());
        }
    }
    for key in left_out {
        groups.remove(&key);
        fixes.dropped(&format!("{field}.*"));
    }
}

fn highest_number(rows: &[Row]) -> u32 {
    rows.iter().map(|row| row.number).max().unwrap_or(0)
}

/// A name as a list and its folder keep it: one line, with no space around
/// it, of at most [`ROW_NAME_MAX_CHARS`] characters.
pub(crate) fn row_name(name: &str) -> String {
    let line: String = name.chars().filter(|c| !c.is_control()).collect();
    let cut: String = line.trim().chars().take(ROW_NAME_MAX_CHARS).collect();
    cut.trim_end().to_string()
}

fn check_rows(rows: &[Row]) -> std::result::Result<(), String> {
    let mut seen = std::collections::BTreeSet::new();
    for row in rows {
        if row.number == 0 || !seen.insert(row.number) {
            return Err("row numbers are unique and start at 1".into());
        }
        if row.name.trim().chars().count() > ROW_NAME_MAX_CHARS {
            return Err(format!(
                "a row name has at most {ROW_NAME_MAX_CHARS} characters"
            ));
        }
    }
    Ok(())
}

/// What a save changes in one device group. A part left out did not change.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    deny_unknown_fields,
    bound(serialize = "F: FixedChoice", deserialize = "F: FixedChoice")
)]
pub struct GroupChange<F: FixedChoice> {
    /// Compare a saved draft with the lifetime of the group it came from.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub membership: Option<uuid::Uuid>,
    /// Remove another device's group. The current device's group is never
    /// removed from the current device.
    #[serde(default)]
    pub remove: bool,
    /// Every row of the group. The group's next number follows.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rows: Option<Vec<Row>>,
    /// The rows the person gave a name. A row saved before and not named here
    /// keeps the name it has: the one sent with it may be an old copy.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub renamed: Vec<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_number: Option<u32>,
    /// Every choice of the group, first to last.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub order: Option<Vec<Choice<F>>>,
}

impl<F: FixedChoice> Default for GroupChange<F> {
    fn default() -> Self {
        Self {
            membership: None,
            remove: false,
            rows: None,
            renamed: Vec::new(),
            next_number: None,
            order: None,
        }
    }
}

/// What a save changes in one list, per device group.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    deny_unknown_fields,
    bound(serialize = "F: FixedChoice", deserialize = "F: FixedChoice")
)]
pub struct ListChanges<F: FixedChoice> {
    #[serde(default)]
    pub groups: BTreeMap<DeviceId, GroupChange<F>>,
}

impl<F: FixedChoice> Default for ListChanges<F> {
    fn default() -> Self {
        Self {
            groups: BTreeMap::new(),
        }
    }
}

impl<F: FixedChoice> ListChanges<F> {
    pub fn is_empty(&self) -> bool {
        self.groups.is_empty()
    }

    /// True when the change touches the current device's group.
    pub fn touches_here(&self, device: &ThisDevice) -> bool {
        device
            .id
            .as_ref()
            .is_some_and(|id| self.groups.contains_key(id))
    }

    /// True when the person gave a row of the current device a name.
    pub(crate) fn names_here(&self, device: &ThisDevice) -> bool {
        let change = device.id.as_ref().and_then(|id| self.groups.get(id));
        change.is_some_and(|change| !change.renamed.is_empty())
    }
}

fn invalid(detail: impl Into<String>) -> UprivError {
    UprivError::FolderListInvalid {
        detail: detail.into(),
    }
}

/// Apply `changes` to `groups`, read again from disk. Only the parts a change
/// carries are written, so what another window saved meanwhile in another
/// part stays. A group of this device is made when a change leaves it holding
/// something; a group goes only by its `remove`.
///
/// A row whose path is new or changed is checked against its group's system;
/// paths may not repeat in a group, and this device's rows may not name the
/// folder of one of the list's fixed choices here (`fixed_here`).
pub fn apply_changes<F: FixedChoice>(
    groups: &mut DeviceGroups<F>,
    changes: &ListChanges<F>,
    device: &ThisDevice,
    fixed_here: &[String],
) -> Result<()> {
    if !changes.is_empty() && device.id.is_none() {
        return Err(UprivError::DeviceUnknown);
    }
    for (id, change) in &changes.groups {
        let here = device.id.as_ref() == Some(id);
        if let Some(expected) = change.membership {
            if groups.group(id).and_then(|g| g.membership) != Some(expected) {
                return Err(invalid("device group changed"));
            }
        }
        if change.remove {
            if here {
                return Err(invalid(
                    "this device's group is removed only from another device",
                ));
            }
            groups.0.remove(id);
            continue;
        }
        let made = here && !groups.0.contains_key(id);
        let group = match groups.0.get_mut(id) {
            Some(group) => group,
            None if here => groups
                .0
                .entry(id.clone())
                .or_insert_with(|| DeviceGroup::for_device(device)),
            None => return Err(invalid("no such device group")),
        };
        let fixed: &[String] = if here { fixed_here } else { &[] };
        if here && group.system != device.system {
            return Err(invalid("device system mismatch"));
        }
        let mut change = change.clone();
        if here {
            if let Some(rows) = change.rows.as_mut() {
                for row in rows {
                    row.path = crate::paths::stored::expand_here(row.path.trim())
                        .ok_or_else(|| invalid("account folder unavailable"))?;
                }
            }
        }
        apply_group_change(group, &change, fixed)?;
        if made && !group.holds_something() {
            groups.0.remove(id);
        }
    }
    Ok(())
}

fn apply_group_change<F: FixedChoice>(
    group: &mut DeviceGroup<F>,
    change: &GroupChange<F>,
    fixed: &[String],
) -> Result<()> {
    if let Some(rows) = &change.rows {
        check_rows(rows).map_err(invalid)?;
        let rows: Vec<Row> = rows
            .iter()
            .map(|row| {
                let saved = group.row(row.number);
                let kept = saved.filter(|_| !change.renamed.contains(&row.number));
                Row {
                    number: row.number,
                    name: kept.map_or_else(|| row_name(&row.name), |saved| saved.name.clone()),
                    path: row.path.trim().to_string(),
                    id: saved
                        .filter(|saved| saved.path == row.path.trim())
                        .and_then(|saved| saved.id.clone()),
                }
            })
            .collect();
        for row in &rows {
            let unchanged = group
                .row(row.number)
                .is_some_and(|before| before.path == row.path);
            if unchanged {
                continue;
            }
            if let Some(issue) = path_issue(group.system, F::LIST, &row.path) {
                return Err(UprivError::FolderPathRefused {
                    path: row.path.clone(),
                    issue,
                });
            }
        }
        refuse_duplicates(group.system, &rows, fixed)?;
        group.rows = rows;
    }
    let asked = change.next_number.unwrap_or(group.next_number);
    if asked == u32::MAX || highest_number(&group.rows) >= u32::MAX - 1 {
        return Err(invalid("row number exhausted"));
    }
    group.next_number = asked
        .max(group.next_number)
        .max(highest_number(&group.rows) + 1);
    if let Some(order) = &change.order {
        let unknown = order
            .iter()
            .any(|choice| matches!(choice, Choice::Row(number) if group.row(*number).is_none()));
        if unknown {
            return Err(invalid("the order names no row of the group"));
        }
        group.order.clone_from(order);
    }
    group.settle();
    Ok(())
}

/// Paths repeat neither inside a group nor against a fixed choice's folder.
pub(crate) fn refuse_duplicates(
    system: DeviceSystem,
    rows: &[Row],
    fixed: &[String],
) -> Result<()> {
    for (index, row) in rows.iter().enumerate() {
        let repeated = rows[..index]
            .iter()
            .map(|other| other.path.as_str())
            .chain(fixed.iter().map(String::as_str))
            .any(|other| same_path(system, &row.path, other));
        if repeated {
            return Err(UprivError::FolderPathDuplicate {
                path: row.path.clone(),
            });
        }
    }
    Ok(())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// A list with a choice that always has a place and one that may have none.
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub(crate) enum Spot {
        Usual,
        Beside,
    }

    impl FixedChoice for Spot {
        const LIST: ListKind = ListKind::UnlockedFolder;
        const ALL: &'static [Self] = &[Self::Usual, Self::Beside];

        fn optional(self) -> bool {
            self == Self::Beside
        }

        fn as_str(self) -> &'static str {
            match self {
                Self::Usual => "usual",
                Self::Beside => "beside_data_folder",
            }
        }
    }

    const USUAL: Choice<Spot> = Choice::Fixed(Spot::Usual);
    const BESIDE: Choice<Spot> = Choice::Fixed(Spot::Beside);

    pub(crate) fn device(machine: &[u8]) -> ThisDevice {
        ThisDevice {
            id: Some(DeviceId::from_machine_id(machine)),
            run_id: "run".into(),
            system: DeviceSystem::Linux,
        }
    }

    fn row(number: u32, path: &str) -> Row {
        Row {
            number,
            name: String::new(),
            path: path.into(),
            id: None,
        }
    }

    fn rows_change(rows: Vec<Row>, order: Option<Vec<Choice<Spot>>>) -> GroupChange<Spot> {
        GroupChange {
            rows: Some(rows),
            order,
            ..GroupChange::default()
        }
    }

    fn changes_for(id: &ThisDevice, change: GroupChange<Spot>) -> ListChanges<Spot> {
        let mut changes = ListChanges::default();
        changes.groups.insert(id.id.clone().unwrap(), change);
        changes
    }

    #[test]
    fn a_choice_is_a_row_number_or_a_fixed_name() {
        let group: DeviceGroup<Spot> = toml::from_str(
            "system = \"linux\"\norder = [2, \"usual\"]\nnext_number = 3\n\
             [[rows]]\nnumber = 2\npath = \"/mnt/a\"\n",
        )
        .unwrap();
        assert_eq!(group.order, [Choice::Row(2), USUAL]);
        let fixed: Choice<Spot> = serde_json::from_str("\"beside_data_folder\"").unwrap();
        assert_eq!(fixed, BESIDE);
        assert!(serde_json::from_str::<Choice<Spot>>("\"elsewhere\"").is_err());
        assert!(serde_json::from_str::<Choice<Spot>>("0").is_err());
    }

    /// The order a list settles on, in the words of the shared cases.
    fn settled_as_text<F: FixedChoice>(order: &serde_json::Value, rows: &[Row]) -> String {
        let order: Vec<Choice<F>> = serde_json::from_value(order.clone()).unwrap();
        serde_json::to_string(&settled_order(&order, rows)).unwrap()
    }

    #[test]
    fn the_order_settles_as_the_shared_cases_say() {
        use crate::folder_list::backup::{AppBackupChoice, VaultBackupChoice};
        use crate::folder_list::data_folder::DataFolderChoice;
        use crate::folder_list::unlocked::{AppUnlockedChoice, VaultUnlockedChoice};
        let cases: Vec<serde_json::Value> = serde_json::from_str(include_str!(
            "../../../../apps/shared/src/domain/folder-lists/list-order-cases.json"
        ))
        .expect("list-order-cases.json");
        assert!(!cases.is_empty());
        for case in &cases {
            let rows: Vec<Row> = case["rows"]
                .as_array()
                .unwrap()
                .iter()
                .map(|number| row(number.as_u64().unwrap() as u32, "/mnt/a"))
                .collect();
            let order = &case["order"];
            let settled = match case["list"].as_str().unwrap() {
                "data_folder" => settled_as_text::<DataFolderChoice>(order, &rows),
                "app_unlocked" => settled_as_text::<AppUnlockedChoice>(order, &rows),
                "vault_unlocked" => settled_as_text::<VaultUnlockedChoice>(order, &rows),
                "app_backup" => settled_as_text::<AppBackupChoice>(order, &rows),
                "vault_backup" => settled_as_text::<VaultBackupChoice>(order, &rows),
                other => panic!("{other}"),
            };
            assert_eq!(settled, case["settled"].to_string(), "{}", case["what"]);
        }
    }

    #[test]
    fn a_corrupt_counter_cannot_wrap_or_change_the_order() {
        let here = device(b"desk");
        let mut groups = DeviceGroups::<Spot>::default();
        groups.0.insert(
            here.id.clone().unwrap(),
            DeviceGroup {
                rows: vec![row(2, "/mnt/a"), row(u32::MAX, "/mnt/b")],
                order: vec![Choice::Row(u32::MAX), USUAL, Choice::Row(2)],
                next_number: u32::MAX,
                ..DeviceGroup::for_device(&here)
            },
        );
        groups.sanitize("devices", &mut Fixes::default());
        let group = groups.here(&here).unwrap();
        assert_eq!(group.next_number, 3);
        assert_eq!(group.order, [Choice::Row(2), USUAL, Choice::Row(1)]);
        assert_eq!(group.row(2).unwrap().path, "/mnt/b");
        assert_eq!(group.rows[0].path, "/mnt/b", "rows follow the order");
    }

    #[test]
    fn a_group_keeps_its_devices_system_and_no_name() {
        let group = DeviceGroup::<Spot>::for_device(&device(b"desk"));
        let text = toml::to_string(&group).unwrap();
        assert!(text.contains("system = \"linux\""));
        assert!(!text.contains("name"));
        assert_eq!(toml::from_str::<DeviceGroup<Spot>>(&text).unwrap(), group);
    }

    #[test]
    fn a_change_makes_this_devices_group_and_keeps_other_parts() {
        let here = device(b"desk");
        let mut groups = DeviceGroups::<Spot>::default();
        apply_changes(
            &mut groups,
            &changes_for(&here, rows_change(vec![row(1, "/mnt/a")], None)),
            &here,
            &[],
        )
        .unwrap();
        let group = groups.here(&here).unwrap();
        assert_eq!(group.system, DeviceSystem::Linux);
        assert_eq!(group.next_number, 2);
        assert_eq!(group.order, [Choice::Row(1), USUAL]);

        // Another window moved a choice meanwhile; a save of the rows keeps it.
        groups.use_always_here(&here, BESIDE);
        apply_changes(
            &mut groups,
            &changes_for(
                &here,
                rows_change(vec![row(1, "/mnt/a"), row(2, "/mnt/b")], None),
            ),
            &here,
            &[],
        )
        .unwrap();
        let group = groups.here(&here).unwrap();
        assert_eq!(group.order, [BESIDE, Choice::Row(1), Choice::Row(2), USUAL]);
        assert_eq!(group.next_number, 3);
    }

    #[test]
    fn a_change_of_the_order_moves_the_rows_with_it() {
        let here = device(b"desk");
        let mut groups = DeviceGroups::<Spot>::default();
        apply_changes(
            &mut groups,
            &changes_for(
                &here,
                rows_change(vec![row(1, "/mnt/a"), row(2, "/mnt/b")], None),
            ),
            &here,
            &[],
        )
        .unwrap();
        let mut moved = rows_change(Vec::new(), Some(vec![Choice::Row(2), USUAL]));
        moved.rows = None;
        apply_changes(&mut groups, &changes_for(&here, moved), &here, &[]).unwrap();
        let group = groups.here(&here).unwrap();
        assert_eq!(group.order, [Choice::Row(2), Choice::Row(1), USUAL]);
        let numbers: Vec<u32> = group.rows.iter().map(|row| row.number).collect();
        assert_eq!(numbers, [2, 1]);
    }

    #[test]
    fn a_folder_id_stays_with_its_path_and_only_core_sets_it() {
        let here = device(b"desk");
        let mut groups = DeviceGroups::<Spot>::default();
        let known = "a".repeat(32);
        let mut sent = row(1, "/mnt/a");
        sent.id = Some("b".repeat(32));
        let rows = vec![sent, row(2, "/mnt/b")];
        apply_changes(
            &mut groups,
            &changes_for(&here, rows_change(rows.clone(), None)),
            &here,
            &[],
        )
        .unwrap();
        assert!(groups.rows_here(&here).iter().all(|row| row.id.is_none()));
        for number in [1, 2] {
            groups.row_here_mut(&here, number).unwrap().id = Some(known.clone());
        }

        let mut named = rows.clone();
        named[0].name = "HD".into();
        named[1].path = "/mnt/c".into();
        apply_changes(
            &mut groups,
            &changes_for(&here, rows_change(named, None)),
            &here,
            &[],
        )
        .unwrap();
        assert_eq!(groups.row_here(&here, 1).unwrap().id, Some(known.clone()));
        assert_eq!(
            groups.row_here(&here, 2).unwrap().id,
            None,
            "another path is another folder"
        );

        // Taken off and added again, the same path is another row.
        let again = vec![row(3, "/mnt/a"), row(2, "/mnt/c")];
        apply_changes(
            &mut groups,
            &changes_for(&here, rows_change(again, None)),
            &here,
            &[],
        )
        .unwrap();
        assert_eq!(groups.row_here(&here, 3).unwrap().id, None);

        groups.row_here_mut(&here, 3).unwrap().id = Some("not an id".into());
        let mut fixes = Fixes::default();
        groups.sanitize("devices", &mut fixes);
        assert_eq!(groups.row_here(&here, 3).unwrap().id, None);
        assert!(!fixes.is_empty());
    }

    #[test]
    fn an_old_draft_cannot_change_a_recreated_group() {
        let here = device(b"desk");
        let id = here.id.clone().unwrap();
        let mut groups = DeviceGroups::<Spot>::default();
        let mut edit = rows_change(vec![row(1, "/old")], None);
        edit.membership = DeviceGroup::<Spot>::for_device(&here).membership;
        groups.0.insert(id, DeviceGroup::for_device(&here));
        assert!(apply_changes(&mut groups, &changes_for(&here, edit), &here, &[]).is_err());
        assert!(groups.rows_here(&here).is_empty());
    }

    #[test]
    fn numbers_are_never_reused_while_the_group_exists() {
        let here = device(b"desk");
        let mut groups = DeviceGroups::<Spot>::default();
        apply_changes(
            &mut groups,
            &changes_for(&here, rows_change(vec![row(1, "/a"), row(2, "/b")], None)),
            &here,
            &[],
        )
        .unwrap();
        apply_changes(
            &mut groups,
            &changes_for(&here, rows_change(vec![row(2, "/b")], None)),
            &here,
            &[],
        )
        .unwrap();
        assert_eq!(groups.here(&here).unwrap().next_number, 3);
    }

    #[test]
    fn a_group_stays_once_its_rows_are_deleted() {
        let here = device(b"desk");
        let other = device(b"laptop");
        let mut groups = DeviceGroups::<Spot>::default();
        for owner in [&here, &other] {
            groups.0.insert(
                owner.id.clone().unwrap(),
                DeviceGroup {
                    rows: vec![row(1, "/a")],
                    order: vec![Choice::Row(1), USUAL],
                    next_number: 2,
                    ..DeviceGroup::for_device(owner)
                },
            );
        }
        for owner in [&here, &other] {
            apply_changes(
                &mut groups,
                &changes_for(owner, rows_change(Vec::new(), None)),
                &here,
                &[],
            )
            .unwrap();
            let group = groups.group(owner.id.as_ref().unwrap()).unwrap();
            assert!(group.rows.is_empty());
            assert_eq!(group.order, [USUAL]);
            assert_eq!(group.next_number, 2);
        }
        let mut fixes = Fixes::default();
        groups.sanitize("devices", &mut fixes);
        assert!(fixes.is_empty(), "{fixes:?}");
        assert_eq!(groups.0.len(), 2);
    }

    #[test]
    fn a_group_is_made_only_to_hold_something() {
        let here = device(b"desk");
        let mut groups = DeviceGroups::<Spot>::default();
        apply_changes(
            &mut groups,
            &changes_for(&here, rows_change(Vec::new(), Some(vec![USUAL]))),
            &here,
            &[],
        )
        .unwrap();
        assert!(groups.is_empty());
        assert_eq!(groups.order_here(&here), [USUAL]);
        for order in [vec![BESIDE, USUAL], vec![USUAL]] {
            apply_changes(
                &mut groups,
                &changes_for(&here, rows_change(Vec::new(), Some(order.clone()))),
                &here,
                &[],
            )
            .unwrap();
            assert_eq!(groups.order_here(&here), order);
        }
        assert!(groups.here(&here).is_some());
    }

    #[test]
    fn an_order_must_name_rows_of_the_group() {
        let here = device(b"desk");
        let mut groups = DeviceGroups::<Spot>::default();
        let refused = apply_changes(
            &mut groups,
            &changes_for(
                &here,
                rows_change(vec![row(1, "/a")], Some(vec![Choice::Row(7)])),
            ),
            &here,
            &[],
        );
        assert!(matches!(refused, Err(UprivError::FolderListInvalid { .. })));
    }

    #[test]
    fn another_devices_group_can_be_removed_and_this_ones_cannot() {
        let here = device(b"desk");
        let other = device(b"laptop");
        let mut groups = DeviceGroups::<Spot>::default();
        for owner in [&here, &other] {
            groups.0.insert(
                owner.id.clone().unwrap(),
                DeviceGroup {
                    rows: vec![row(1, "/a")],
                    ..DeviceGroup::for_device(owner)
                },
            );
        }
        let remove = GroupChange {
            remove: true,
            ..GroupChange::default()
        };
        assert!(
            apply_changes(&mut groups, &changes_for(&here, remove.clone()), &here, &[]).is_err()
        );
        apply_changes(&mut groups, &changes_for(&other, remove), &here, &[]).unwrap();
        assert!(groups.group(other.id.as_ref().unwrap()).is_none());
        assert!(groups.here(&here).is_some());
    }

    #[test]
    fn an_unknown_device_changes_nothing() {
        let unknown = ThisDevice {
            id: None,
            ..device(b"desk")
        };
        let mut groups = DeviceGroups::<Spot>::default();
        let mut changes = ListChanges::default();
        changes.groups.insert(
            DeviceId::from_machine_id(b"x"),
            rows_change(Vec::new(), None),
        );
        assert!(matches!(
            apply_changes(&mut groups, &changes, &unknown, &[]),
            Err(UprivError::DeviceUnknown)
        ));
    }

    #[test]
    fn a_new_path_is_checked_against_the_groups_system() {
        let here = device(b"desk");
        let mut groups = DeviceGroups::<Spot>::default();
        let refused = apply_changes(
            &mut groups,
            &changes_for(&here, rows_change(vec![row(1, r"D:\Folder")], None)),
            &here,
            &[],
        );
        assert!(matches!(
            refused,
            Err(UprivError::FolderPathRefused {
                issue: crate::folder_list::PathIssue::NotAbsolute,
                ..
            })
        ));
        let inside = apply_changes(
            &mut groups,
            &changes_for(
                &here,
                rows_change(vec![row(1, "/mnt/a/upriv-backups/notes")], None),
            ),
            &here,
            &[],
        );
        assert!(matches!(
            inside,
            Err(UprivError::FolderPathRefused {
                issue: crate::folder_list::PathIssue::Overlap,
                ..
            })
        ));
    }

    #[test]
    fn a_path_already_in_the_group_or_a_fixed_folder_is_a_duplicate() {
        let here = device(b"desk");
        let mut groups = DeviceGroups::<Spot>::default();
        let twice = apply_changes(
            &mut groups,
            &changes_for(
                &here,
                rows_change(vec![row(1, "/mnt/a"), row(2, "/mnt/a/")], None),
            ),
            &here,
            &[],
        );
        assert!(matches!(twice, Err(UprivError::FolderPathDuplicate { .. })));
        let beside = apply_changes(
            &mut groups,
            &changes_for(&here, rows_change(vec![row(1, "/data")], None)),
            &here,
            &["/data/".to_string()],
        );
        assert!(matches!(
            beside,
            Err(UprivError::FolderPathDuplicate { .. })
        ));
    }

    #[test]
    fn a_row_kept_as_it_was_is_not_checked_again() {
        let here = device(b"desk");
        let mut groups = DeviceGroups::<Spot>::default();
        groups.0.insert(
            here.id.clone().unwrap(),
            DeviceGroup {
                rows: vec![row(1, "relative")],
                next_number: 2,
                ..DeviceGroup::for_device(&here)
            },
        );
        apply_changes(
            &mut groups,
            &changes_for(
                &here,
                rows_change(vec![row(1, "relative"), row(2, "/mnt/b")], None),
            ),
            &here,
            &[],
        )
        .unwrap();
        assert_eq!(groups.here(&here).unwrap().rows.len(), 2);
    }

    #[test]
    fn a_list_read_from_a_file_is_fixed_and_keeps_every_row() {
        let here = device(b"desk");
        let mut groups = DeviceGroups::<Spot>::default();
        let long = "n".repeat(ROW_NAME_MAX_CHARS + 5);
        groups.0.insert(
            here.id.clone().unwrap(),
            DeviceGroup {
                rows: vec![
                    row(4, "/mnt/a"),
                    row(0, "/mnt/b"),
                    row(4, "/mnt/c"),
                    Row {
                        name: long,
                        ..row(2, "relative")
                    },
                ],
                next_number: 1,
                order: vec![Choice::Row(9), Choice::Row(4), Choice::Row(4)],
                ..DeviceGroup::for_device(&here)
            },
        );
        let mut fixes = Fixes::default();
        groups.sanitize("devices", &mut fixes);
        let group = groups.here(&here).unwrap();
        let numbers: Vec<u32> = group.rows.iter().map(|row| row.number).collect();
        assert_eq!(numbers, [4, 5, 6, 2]);
        assert_eq!(group.next_number, 7);
        assert_eq!(
            group.order,
            [4, 5, 6, 2]
                .map(Choice::Row)
                .into_iter()
                .chain([USUAL])
                .collect::<Vec<_>>()
        );
        assert_eq!(group.rows[3].name.chars().count(), ROW_NAME_MAX_CHARS);
        assert_eq!(group.rows[3].path, "relative", "a refused path stays");
        assert!(!fixes.is_empty());
        let mut again = Fixes::default();
        groups.sanitize("devices", &mut again);
        assert!(again.is_empty(), "{again:?}");
    }

    #[test]
    fn a_group_whose_system_does_not_read_is_this_device_s_or_left_out() {
        let here = this_device();
        let other = device(b"laptop");
        let mut tree: toml::Table = toml::from_str(&format!(
            "[list.devices.{}]\nsystem = \"beos\"\n\n[list.devices.{}]\nnext_number = 1\n",
            here.id.as_ref().unwrap().as_str(),
            other.id.as_ref().unwrap().as_str(),
        ))
        .unwrap();
        let mut fixes = Fixes::default();
        prepare_groups(&mut tree, "list.devices", &mut fixes);
        let groups = tree["list"]["devices"].as_table().unwrap();
        assert_eq!(groups.len(), 1);
        assert_eq!(
            groups[here.id.as_ref().unwrap().as_str()]["system"].as_str(),
            Some(here.system.as_str())
        );
    }

    #[test]
    fn other_devices_are_listed_apart_from_this_one() {
        let here = device(b"desk");
        let other = device(b"laptop");
        let mut groups = DeviceGroups::<Spot>::default();
        for owner in [&here, &other] {
            groups.0.insert(
                owner.id.clone().unwrap(),
                DeviceGroup {
                    rows: vec![row(1, "/a")],
                    ..DeviceGroup::for_device(owner)
                },
            );
        }
        let others: Vec<_> = groups.others(&here).map(|(id, _)| id.clone()).collect();
        assert_eq!(others, vec![other.id.clone().unwrap()]);
    }
}
