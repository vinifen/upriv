import type { FolderNameStatus } from "./status";
import type { DeviceGroups, DeviceId, FolderRow } from "./types";

/**
 * A folder holds its own name, which every list that leads there shows. A
 * list keeps a copy, for a folder that does not answer or is not there yet.
 */

/** What the folder of a row's path says of its name; nothing while its check runs or could not run. */
export type NameOf = (path: string) => FolderNameStatus | null | undefined;

/** `row` with the name its card shows: the one typed, else the folder's, else the list's copy. */
export function namedRow(row: FolderRow, status: FolderNameStatus | null | undefined): FolderRow {
  const said = status?.text ?? null;
  return row.renamed || said === null || said === row.name ? row : { ...row, name: said };
}

/** `groups` with this device's rows named as their cards show them. */
export function namedGroups<F extends string>(
  groups: DeviceGroups<F>,
  hereId: DeviceId | null,
  nameOf: NameOf,
): DeviceGroups<F> {
  const group = hereId ? groups[hereId] : undefined;
  if (!hereId || !group) return groups;
  const rows = group.rows.map((row) => namedRow(row, nameOf(row.path)));
  return { ...groups, [hereId]: { ...group, rows } };
}

/** `row` as the person typed its name. Typed back as it was, the row has no new name. */
export function typedName(
  row: FolderRow,
  saved: FolderRow | undefined,
  status: FolderNameStatus | null | undefined,
  name: string,
): FolderRow {
  const kept = { ...row, name: saved?.name ?? offeredName(status) ?? "" };
  delete kept.renamed;
  return name === namedRow(kept, status).name ? kept : { ...row, name, renamed: true };
}

/** The name a folder just added starts with: its own, or the one suggested. */
export function offeredName(status: FolderNameStatus | null | undefined): string | null {
  return status ? (status.text ?? status.suggested ?? "") : null;
}
