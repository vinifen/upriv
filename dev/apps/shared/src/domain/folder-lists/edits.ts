import type { DeviceSystem } from "../device";
import {
  ROW_NAME_MAX_CHARS,
  type DeviceGroup,
  type DeviceGroups,
  type DeviceId,
  type FolderListPolicy,
  type FolderRow,
  type Selection,
} from "./types";

/**
 * The pure edits a draft makes to one list. Each returns new groups and never
 * changes the ones it was given. A group is made the first time it holds
 * something and stays until Remove device takes it (`removeGroup`): deleting
 * its rows or selecting the default again keeps it.
 */

/** The current device as a list edits it: it has an ID. */
export interface HereDevice {
  id: DeviceId;
  system: DeviceSystem;
}

/** This device's group, or the group it would get. */
export function groupHere<F extends string>(
  groups: DeviceGroups<F>,
  here: HereDevice,
  policy: FolderListPolicy<F>,
): DeviceGroup<F> {
  return (
    groups[here.id] ?? {
      system: here.system,
      selected: policy.fallback,
      next_number: 1,
      rows: [],
    }
  );
}

/** What this device uses: its group's selection, or the list's default. */
export function selectionHere<F extends string>(
  groups: DeviceGroups<F>,
  hereId: DeviceId | null,
  policy: FolderListPolicy<F>,
): Selection<F> {
  return (hereId ? groups[hereId]?.selected : undefined) ?? policy.fallback;
}

/** True while another device has a group in the list: only then does it show devices. */
export function hasOtherDevices<F extends string>(
  groups: DeviceGroups<F>,
  hereId: DeviceId | null,
): boolean {
  return Object.keys(groups).some((id) => id !== hereId);
}

/** Another device's card: its group, or its saved group while Remove device marks it. */
export interface OtherGroup<F extends string> {
  id: DeviceId;
  group: DeviceGroup<F>;
  /** Remove device marked it: Save drops this list's setting for it. */
  removed: boolean;
}

/**
 * The other devices of the draft, with every saved one the draft removed, by
 * system, reserved number, then ID, so a marked card keeps its place.
 */
export function otherGroups<F extends string>(
  groups: DeviceGroups<F>,
  saved: DeviceGroups<F>,
  hereId: DeviceId | null,
  labels: import("../device").DeviceRegistry = {},
): OtherGroup<F>[] {
  const order = (id: string, system: DeviceSystem) =>
    labels[id]?.system === system ? labels[id].number : Infinity;
  const removed = removedGroups(saved, groups, hereId);
  return [
    ...Object.entries(groups)
      .filter(([id]) => id !== hereId)
      .map(([id, group]) => ({ id, group, removed: false })),
    ...removed.map((id) => ({ id, group: saved[id], removed: true })),
  ].sort(
    (a, b) =>
      a.group.system.localeCompare(b.group.system) ||
      order(a.id, a.group.system) - order(b.id, b.group.system) ||
      a.id.localeCompare(b.id),
  );
}

/** Saved groups of other devices that the draft removed. */
export function removedGroups<F extends string>(
  saved: DeviceGroups<F>,
  draft: DeviceGroups<F>,
  hereId: DeviceId | null,
): DeviceId[] {
  return Object.keys(saved).filter((id) => id !== hereId && !draft[id]);
}

/** Rows, or a selection other than the list's default: what a group is made for. */
export function holdsSomething<F extends string>(
  group: DeviceGroup<F>,
  policy: FolderListPolicy<F>,
): boolean {
  return group.rows.length > 0 || group.selected !== policy.fallback;
}

function withGroup<F extends string>(
  groups: DeviceGroups<F>,
  id: DeviceId,
  group: DeviceGroup<F>,
  policy: FolderListPolicy<F>,
): DeviceGroups<F> {
  if (!groups[id] && !holdsSomething(group, policy)) return groups;
  return { ...groups, [id]: group };
}

function editGroup<F extends string>(
  groups: DeviceGroups<F>,
  id: DeviceId,
  policy: FolderListPolicy<F>,
  edit: (group: DeviceGroup<F>) => DeviceGroup<F>,
): DeviceGroups<F> {
  const group = groups[id];
  return group ? withGroup(groups, id, edit(group), policy) : groups;
}

/** A row name as kept: trimmed, at most `ROW_NAME_MAX_CHARS` characters. */
export function normalizeRowName(name: string): string {
  return limitRowName(name.trim());
}

/** A row name as typed, cut at `ROW_NAME_MAX_CHARS` characters; core trims it on save. */
function limitRowName(name: string): string {
  return Array.from(name).slice(0, ROW_NAME_MAX_CHARS).join("");
}

/** Add a folder to this device's group and select it. */
export function addRow<F extends string>(
  groups: DeviceGroups<F>,
  here: HereDevice,
  policy: FolderListPolicy<F>,
  path: string,
  name = "",
): { groups: DeviceGroups<F>; number: number } {
  const group = groupHere(groups, here, policy);
  const number = group.next_number;
  const row: FolderRow = { number, name: normalizeRowName(name), path };
  return {
    groups: withGroup(
      groups,
      here.id,
      { ...group, rows: [...group.rows, row], next_number: number + 1, selected: number },
      policy,
    ),
    number,
  };
}

/**
 * Add a folder to another device's group, as text: its selection stays, since
 * only that device chooses. The group must exist.
 */
export function appendRow<F extends string>(
  groups: DeviceGroups<F>,
  id: DeviceId,
  policy: FolderListPolicy<F>,
  path: string,
  name = "",
): { groups: DeviceGroups<F>; number: number } {
  const group = groups[id];
  if (!group) return { groups, number: 0 };
  const number = group.next_number;
  const row: FolderRow = { number, name: normalizeRowName(name), path };
  return {
    groups: withGroup(
      groups,
      id,
      { ...group, rows: [...group.rows, row], next_number: number + 1 },
      policy,
    ),
    number,
  };
}

/** Rename a row, or change its path. Never changes the selection. */
export function updateRow<F extends string>(
  groups: DeviceGroups<F>,
  id: DeviceId,
  number: number,
  patch: { name?: string; path?: string },
  policy: FolderListPolicy<F>,
): DeviceGroups<F> {
  return editGroup(groups, id, policy, (group) => ({
    ...group,
    rows: group.rows.map((row) =>
      row.number === number
        ? {
            ...row,
            // Kept as typed, so a space typed between words stays.
            ...(patch.name !== undefined ? { name: limitRowName(patch.name) } : {}),
            ...(patch.path !== undefined ? { path: patch.path } : {}),
          }
        : row,
    ),
  }));
}

/** Move a row one place up (`-1`) or down (`1`): the order is the priority. */
export function moveRow<F extends string>(
  groups: DeviceGroups<F>,
  id: DeviceId,
  number: number,
  delta: -1 | 1,
  policy: FolderListPolicy<F>,
): DeviceGroups<F> {
  return editGroup(groups, id, policy, (group) => {
    const from = group.rows.findIndex((row) => row.number === number);
    const to = from + delta;
    if (from < 0 || to < 0 || to >= group.rows.length) return group;
    const rows = [...group.rows];
    [rows[from], rows[to]] = [rows[to], rows[from]];
    return { ...group, rows };
  });
}

/**
 * Take a row off the list; its folder stays. When it was selected, select the
 * first available row or the list's fallback. A folder marked for deletion
 * cannot take over.
 */
export function removeRow<F extends string>(
  groups: DeviceGroups<F>,
  id: DeviceId,
  number: number,
  policy: FolderListPolicy<F>,
  choiceDisabled?: (choice: Selection<F>) => boolean,
): DeviceGroups<F> {
  return editGroup(groups, id, policy, (group) => {
    const rows = group.rows.filter((row) => row.number !== number);
    const selected =
      group.selected === number
        ? (rows.find((row) => !choiceDisabled?.(row.number))?.number ?? policy.fallback)
        : group.selected;
    return { ...group, rows, selected };
  });
}

/** One row rendered in a folder list: either active in the draft or a saved row marked for removal. */
export interface DisplayFolderRow {
  row: FolderRow;
  /** True when this saved row was removed in the draft and awaits Save/Apply (can be undone). */
  removed: boolean;
}

/** Saved rows of `id` that were removed in `draft` and still await Save/Apply. */
export function removedSavedRows<F extends string>(
  saved: DeviceGroups<F>,
  draft: DeviceGroups<F>,
  id: DeviceId | null,
): FolderRow[] {
  if (!id) return [];
  const savedRows = saved[id]?.rows ?? [];
  if (savedRows.length === 0) return [];
  const kept = new Set((draft[id]?.rows ?? []).map((row) => row.number));
  return savedRows.filter((row) => !kept.has(row.number));
}

/**
 * Rows to display for one device: active `draftRows` in their current order,
 * with any removed saved rows anchored right where they sat relative to the
 * next surviving saved row (or after surviving saved rows, before newly added rows).
 */
export function displayFolderRows(
  savedRows: readonly FolderRow[],
  draftRows: readonly FolderRow[],
): DisplayFolderRow[] {
  if (savedRows.length === 0) {
    return draftRows.map((row) => ({ row, removed: false }));
  }
  const draftNumbers = new Set(draftRows.map((row) => row.number));
  const savedNumbers = new Set(savedRows.map((row) => row.number));
  const beforeAnchor = new Map<number, FolderRow[]>();
  const tail: FolderRow[] = [];
  let pending: FolderRow[] = [];
  for (const savedRow of savedRows) {
    if (!draftNumbers.has(savedRow.number)) {
      pending.push(savedRow);
    } else if (pending.length > 0) {
      beforeAnchor.set(savedRow.number, pending);
      pending = [];
    }
  }
  if (pending.length > 0) tail.push(...pending);
  if (beforeAnchor.size === 0 && tail.length === 0) {
    return draftRows.map((row) => ({ row, removed: false }));
  }
  const result: DisplayFolderRow[] = [];
  let lastSavedIdx = -1;
  draftRows.forEach((row, idx) => {
    if (savedNumbers.has(row.number)) lastSavedIdx = idx;
  });
  if (lastSavedIdx < 0 && tail.length > 0) {
    for (const removed of tail) result.push({ row: removed, removed: true });
  }
  draftRows.forEach((row, idx) => {
    const before = beforeAnchor.get(row.number);
    if (before) {
      for (const removed of before) result.push({ row: removed, removed: true });
    }
    result.push({ row, removed: false });
    if (idx === lastSavedIdx && tail.length > 0) {
      for (const removed of tail) result.push({ row: removed, removed: true });
    }
  });
  return result;
}

/**
 * Restore a saved row that was removed from `groups[id]`, placing it back at
 * its original relative position without changing the selection.
 */
export function restoreRow<F extends string>(
  groups: DeviceGroups<F>,
  saved: DeviceGroups<F>,
  id: DeviceId,
  number: number,
  policy: FolderListPolicy<F>,
): DeviceGroups<F> {
  const savedGroup = saved[id];
  if (!savedGroup) return groups;
  const savedIdx = savedGroup.rows.findIndex((row) => row.number === number);
  if (savedIdx < 0) return groups;
  const target = savedGroup.rows[savedIdx];
  return editGroup(groups, id, policy, (group) => {
    if (group.rows.some((row) => row.number === number)) return group;
    let insertAt = -1;
    for (let i = savedIdx + 1; i < savedGroup.rows.length; i += 1) {
      const idx = group.rows.findIndex(
        (candidate) => candidate.number === savedGroup.rows[i].number,
      );
      if (idx >= 0) {
        insertAt = idx;
        break;
      }
    }
    if (insertAt < 0) {
      let afterIdx = -1;
      for (let i = savedIdx - 1; i >= 0; i -= 1) {
        const idx = group.rows.findIndex(
          (candidate) => candidate.number === savedGroup.rows[i].number,
        );
        if (idx >= 0) {
          afterIdx = idx;
          break;
        }
      }
      insertAt = afterIdx >= 0 ? afterIdx + 1 : 0;
    }
    const rows = [...group.rows];
    rows.splice(insertAt, 0, target);
    return { ...group, rows };
  });
}

/** Select `selection` on this device. */
export function selectHere<F extends string>(
  groups: DeviceGroups<F>,
  here: HereDevice,
  policy: FolderListPolicy<F>,
  selection: Selection<F>,
): DeviceGroups<F> {
  return withGroup(
    groups,
    here.id,
    { ...groupHere(groups, here, policy), selected: selection },
    policy,
  );
}

/**
 * Remove device: drop another device's group, its rows and its selection.
 * Only this list's setting goes; that device keeps working with the list's
 * default. A saved group stays marked until Save (`otherGroups`), and Undo
 * brings it back (`restoreGroup`); one made in this draft just goes. The
 * current device's group is never removed here.
 */
export function removeGroup<F extends string>(
  groups: DeviceGroups<F>,
  id: DeviceId,
): DeviceGroups<F> {
  const next = { ...groups };
  delete next[id];
  return next;
}

/** Undo of Remove device: the group comes back as it was saved. */
export function restoreGroup<F extends string>(
  groups: DeviceGroups<F>,
  saved: DeviceGroups<F>,
  id: DeviceId,
): DeviceGroups<F> {
  const group = saved[id];
  return group && !groups[id] ? { ...groups, [id]: group } : groups;
}
