import type { DeviceSystem } from "../device";
import { offeredName, typedName, type NameOf } from "./names";
import { sameOrder, settledOrder, settleGroup } from "./order";
import type { FolderNameStatus } from "./status";
import {
  ROW_NAME_MAX_CHARS,
  type Choice,
  type DeviceGroup,
  type DeviceGroups,
  type DeviceId,
  type FolderListPolicy,
  type FolderRow,
} from "./types";

/**
 * The pure edits a draft makes to one list. Each returns new groups and never
 * changes the ones it was given. A group is made the first time it holds
 * something and stays until Remove device takes it (`removeGroup`): deleting
 * its rows or going back to the list's own order keeps it.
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
      order: settledOrder([], [], policy),
      next_number: 1,
      rows: [],
    }
  );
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

/** Rows, or an order other than the list's own: what a group is made for. */
export function holdsSomething<F extends string>(
  group: DeviceGroup<F>,
  policy: FolderListPolicy<F>,
): boolean {
  return group.rows.length > 0 || !sameOrder(group.order, settledOrder([], [], policy));
}

function withGroup<F extends string>(
  groups: DeviceGroups<F>,
  id: DeviceId,
  group: DeviceGroup<F>,
  policy: FolderListPolicy<F>,
): DeviceGroups<F> {
  if (!groups[id] && !holdsSomething(group, policy)) return groups;
  return { ...groups, [id]: settleGroup(group, policy) };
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

/** `group` with a new row for `path`. Its place in the order is the caller's. */
function withNewRow<F extends string>(
  group: DeviceGroup<F>,
  path: string,
  name: string,
): DeviceGroup<F> {
  const row: FolderRow = { number: group.next_number, name: normalizeRowName(name), path };
  return { ...group, rows: [...group.rows, row], next_number: row.number + 1 };
}

/** Add a folder to this device's group, first in its order: it is the one to use. */
export function addRow<F extends string>(
  groups: DeviceGroups<F>,
  here: HereDevice,
  policy: FolderListPolicy<F>,
  path: string,
  name = "",
): { groups: DeviceGroups<F>; number: number } {
  const group = groupHere(groups, here, policy);
  const number = group.next_number;
  const added = withNewRow(group, path, name);
  return {
    groups: withGroup(groups, here.id, { ...added, order: [number, ...added.order] }, policy),
    number,
  };
}

/**
 * Add a folder to another device's group, as text, below its other rows, so
 * what that device uses first stays. The group must exist.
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
  return {
    groups: withGroup(groups, id, withNewRow(group, path, name), policy),
    number: group.next_number,
  };
}

/** Change one row of a group, which keeps its place in the order. */
function editRow<F extends string>(
  groups: DeviceGroups<F>,
  id: DeviceId,
  number: number,
  policy: FolderListPolicy<F>,
  edit: (row: FolderRow) => FolderRow,
): DeviceGroups<F> {
  return editGroup(groups, id, policy, (group) => ({
    ...group,
    rows: group.rows.map((row) => (row.number === number ? edit(row) : row)),
  }));
}

/**
 * Name a row, as typed, so a space typed between words stays. `status` is
 * what its folder says of the name, when this device can ask.
 */
export function renameRow<F extends string>(
  groups: DeviceGroups<F>,
  saved: DeviceGroups<F>,
  id: DeviceId,
  number: number,
  name: string,
  policy: FolderListPolicy<F>,
  status?: FolderNameStatus | null,
): DeviceGroups<F> {
  const old = saved[id]?.rows.find((row) => row.number === number);
  return editRow(groups, id, number, policy, (row) =>
    typedName(row, old, status, limitRowName(name)),
  );
}

/** Point a row at another folder. */
export function setRowPath<F extends string>(
  groups: DeviceGroups<F>,
  id: DeviceId,
  number: number,
  path: string,
  policy: FolderListPolicy<F>,
): DeviceGroups<F> {
  return editRow(groups, id, number, policy, (row) => ({ ...row, path }));
}

/**
 * Give each folder just added to this device's group the name it has, or the
 * one suggested, once its check answered. What the person typed stays.
 * Answers `groups` itself when nothing changes.
 */
export function nameNewRows<F extends string>(
  groups: DeviceGroups<F>,
  saved: DeviceGroups<F>,
  hereId: DeviceId,
  nameOf: NameOf,
  policy: FolderListPolicy<F>,
): DeviceGroups<F> {
  const loaded = saved[hereId]?.rows ?? [];
  let next = groups;
  for (const row of groups[hereId]?.rows ?? []) {
    if (row.renamed || loaded.some((old) => old.number === row.number)) continue;
    const name = offeredName(nameOf(row.path));
    if (name === null || name === row.name) continue;
    next = editRow(next, hereId, row.number, policy, (current) => ({ ...current, name }));
  }
  return next;
}

/** Move a choice of a device by a signed offset, preserving the order of its neighbors. */
export function moveChoice<F extends string>(
  groups: DeviceGroups<F>,
  device: HereDevice,
  choice: Choice<F>,
  delta: number,
  policy: FolderListPolicy<F>,
): DeviceGroups<F> {
  const group = groupHere(groups, device, policy);
  const from = group.order.indexOf(choice);
  const to = from + delta;
  if (!Number.isInteger(delta) || !delta || from < 0 || to < 0 || to >= group.order.length)
    return groups;
  const order = [...group.order];
  order.splice(from, 1);
  order.splice(to, 0, choice);
  return withGroup(groups, device.id, { ...group, order }, policy);
}

/** Use always: put a choice of a device first, also an optional one its list does not hold yet. */
export function putFirst<F extends string>(
  groups: DeviceGroups<F>,
  device: HereDevice,
  choice: Choice<F>,
  policy: FolderListPolicy<F>,
): DeviceGroups<F> {
  const group = groupHere(groups, device, policy);
  const order = [choice, ...group.order.filter((other) => other !== choice)];
  return withGroup(groups, device.id, { ...group, order }, policy);
}

/** The list's optional fixed choice while `order` leaves it out; `null` otherwise. */
export function unlistedChoice<F extends string>(
  order: readonly Choice<F>[],
  { optional }: FolderListPolicy<F>,
): F | null {
  return optional !== undefined && !order.includes(optional) ? optional : null;
}

/** Put the list's optional fixed choice in the order, after every other: Upriv may use it. */
export function addOptional<F extends string>(
  groups: DeviceGroups<F>,
  here: HereDevice,
  policy: FolderListPolicy<F>,
): DeviceGroups<F> {
  const group = groupHere(groups, here, policy);
  const unlisted = unlistedChoice(group.order, policy);
  if (unlisted === null) return groups;
  return withGroup(groups, here.id, { ...group, order: [...group.order, unlisted] }, policy);
}

/** Take the list's optional fixed choice out of the order: Upriv stops using it. */
export function removeOptional<F extends string>(
  groups: DeviceGroups<F>,
  here: HereDevice,
  policy: FolderListPolicy<F>,
): DeviceGroups<F> {
  return editGroup(groups, here.id, policy, (group) => ({
    ...group,
    order: group.order.filter((choice) => choice !== policy.optional),
  }));
}

/** Take a row off the list; its folder stays. */
export function removeRow<F extends string>(
  groups: DeviceGroups<F>,
  id: DeviceId,
  number: number,
  policy: FolderListPolicy<F>,
): DeviceGroups<F> {
  return editGroup(groups, id, policy, (group) => ({
    ...group,
    rows: group.rows.filter((row) => row.number !== number),
  }));
}

/** A choice as a list shows it. */
export interface DisplayChoice<F extends string> {
  choice: Choice<F>;
  /** The row it names; `null` for a fixed choice. */
  row: FolderRow | null;
  /** A saved row the draft removed: it goes with Save, and Undo brings it back. */
  removed: boolean;
  /** Its place in the order, from 1; a removed row's is the one it is saved with. */
  place: number;
}

/**
 * Where a saved choice goes among `current`: right before the first of those
 * saved after it that is there, or last.
 */
function savedPlace<F extends string>(
  choice: Choice<F>,
  saved: readonly Choice<F>[],
  current: readonly Choice<F>[],
): number {
  const after = saved.slice(saved.indexOf(choice) + 1).find((other) => current.includes(other));
  return after === undefined ? current.length : current.indexOf(after);
}

/**
 * The choices of one device to show: the draft's in their order, each with
 * its row, and the saved rows it removed where they were.
 */
export function displayChoices<F extends string>(
  saved: DeviceGroup<F> | undefined,
  draft: Pick<DeviceGroup<F>, "order" | "rows">,
): DisplayChoice<F>[] {
  const shown: DisplayChoice<F>[] = draft.order.map((choice, index) => ({
    choice,
    row: draft.rows.find((row) => row.number === choice) ?? null,
    removed: false,
    place: index + 1,
  }));
  const savedOrder = saved?.order ?? [];
  // Last to first, so removed rows next to each other keep their order.
  for (const row of [...(saved?.rows ?? [])].reverse()) {
    if (draft.rows.some((other) => other.number === row.number)) continue;
    const at = savedPlace<F>(
      row.number,
      savedOrder,
      shown.map(({ choice }) => choice),
    );
    const place = savedOrder.indexOf(row.number) + 1;
    shown.splice(at, 0, { choice: row.number, row, removed: true, place });
  }
  return shown;
}

/** Undo of a row's removal: it comes back as it was saved, where it was. */
export function restoreRow<F extends string>(
  groups: DeviceGroups<F>,
  saved: DeviceGroups<F>,
  id: DeviceId,
  number: number,
  policy: FolderListPolicy<F>,
): DeviceGroups<F> {
  const before = saved[id];
  const row = before?.rows.find((other) => other.number === number);
  if (!before || !row) return groups;
  return editGroup(groups, id, policy, (group) => {
    if (group.rows.some((other) => other.number === number)) return group;
    const order = [...group.order];
    order.splice(savedPlace(number, before.order, order), 0, number);
    return { ...group, order, rows: [...group.rows, row] };
  });
}

/**
 * Remove device: drop another device's group. Only this list's setting goes;
 * that device keeps working with the list's own order. A saved group stays
 * marked until Save (`otherGroups`), and Undo brings it back
 * (`restoreGroup`); one made in this draft just goes. The current device's
 * group is never removed here.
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
