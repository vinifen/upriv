import { holdsSomething } from "./edits";
import { sameOrder } from "./order";
import { folderPathIssue, sameFolderPath } from "./paths";
import type {
  DeviceGroup,
  DeviceGroups,
  DeviceId,
  FolderListPolicy,
  FolderPathIssue,
  FolderRow,
  GroupChange,
  ListChanges,
} from "./types";

/**
 * What a save sends for one list: per device group, only the parts that
 * changed (its rows, its order), so core applies them to the file it reads
 * again and what another window saved meanwhile in another part stays.
 */
export function listChanges<F extends string>(
  before: DeviceGroups<F>,
  after: DeviceGroups<F>,
  policy: FolderListPolicy<F>,
): ListChanges<F> {
  const groups: Record<DeviceId, GroupChange<F>> = {};
  for (const id of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const change = groupChange(before[id], after[id], policy);
    if (change)
      groups[id] = before[id]?.membership
        ? { ...change, membership: before[id].membership }
        : change;
  }
  return { groups };
}

export function isEmptyListChanges<F extends string>(changes: ListChanges<F>): boolean {
  return Object.keys(changes.groups).length === 0;
}

function groupChange<F extends string>(
  before: DeviceGroup<F> | undefined,
  after: DeviceGroup<F> | undefined,
  policy: FolderListPolicy<F>,
): GroupChange<F> | null {
  // Only Remove device takes a group, and only another device's.
  if (!after) return before ? { remove: true } : null;
  // A group this draft made and emptied again was never saved.
  if (!before && !holdsSomething(after, policy)) return null;
  const change: GroupChange<F> = {};
  if (!before || !sameRows(before.rows, after.rows)) {
    change.rows = after.rows.map(sentRow);
    const named = after.rows.filter((row) => row.renamed || (row.name && isNew(before, row)));
    if (named.length > 0) change.renamed = named.map((row) => row.number);
  }
  if (!before || before.next_number !== after.next_number) change.next_number = after.next_number;
  if (!before || !sameOrder(before.order, after.order)) change.order = after.order;
  return Object.keys(change).length > 0 ? change : null;
}

/** A row as core reads it: which names the person typed goes beside the rows. */
function sentRow(row: FolderRow): FolderRow {
  const sent = { ...row };
  delete sent.renamed;
  return sent;
}

/** Whole device groups as core reads them, for settings that are sent with their lists. */
export function sentGroups<F extends string>(groups: DeviceGroups<F>): DeviceGroups<F> {
  return Object.fromEntries(
    Object.entries(groups).map(([id, group]) => [id, { ...group, rows: group.rows.map(sentRow) }]),
  );
}

/** The same rows, in any order, once core trims their paths: nothing of them to save. */
function sameRows(a: readonly FolderRow[], b: readonly FolderRow[]): boolean {
  return a.length === b.length && b.every((row) => !rowUnsaved({ rows: a }, row));
}

/** The rows of a group as it was loaded; none for a group the draft made. */
type LoadedRows = { rows: readonly FolderRow[] } | undefined;

function isNew(before: LoadedRows, row: FolderRow): boolean {
  return !before?.rows.some((old) => old.number === row.number);
}

/**
 * A row a save would write: new, named by the person, or with another path
 * once core trims it. A move alone leaves the row as it was saved, and so
 * does a folder that says another name than the list's copy.
 */
export function rowUnsaved(before: LoadedRows, row: FolderRow): boolean {
  const old = before?.rows.find((candidate) => candidate.number === row.number);
  return !old || row.renamed === true || old.path.trim() !== row.path.trim();
}

/** What is wrong with a row of a draft. */
export type RowProblem = FolderPathIssue | "duplicate";

/** The folder a row's path opens; a path whose landing is not known opens itself. */
export type LandsAt = (path: string) => string;

const ITSELF: LandsAt = (path) => path;

/**
 * The problems of the rows of `after`, as core checks them when a save
 * carries the group's rows: a new or changed path against the group's
 * system, and every path, loaded ones too, against the group's other paths
 * and the folders of the fixed choices (`fixedFolders`), each compared by
 * the folder it opens (`landsAt`). A group whose rows did not change sends
 * none, and has no problem.
 */
export function rowProblems<F extends string>(
  before: DeviceGroup<F> | undefined,
  after: DeviceGroup<F>,
  policy: FolderListPolicy<F>,
  fixedFolders: readonly string[] = [],
  landsAt: LandsAt = ITSELF,
): Map<number, RowProblem> {
  const problems = new Map<number, RowProblem>();
  if (before && sameRows(before.rows, after.rows)) return problems;
  after.rows.forEach((row, index) => {
    const loaded = before?.rows.some(
      (old) => old.number === row.number && old.path.trim() === row.path.trim(),
    );
    const issue = loaded ? null : folderPathIssue(after.system, policy.kind, row.path);
    if (issue) {
      problems.set(row.number, issue);
      return;
    }
    const lands = landsAt(row.path);
    const others = after.rows.filter((_, at) => at !== index).map((other) => landsAt(other.path));
    const repeated = [...others, ...fixedFolders].some((other) =>
      sameFolderPath(after.system, lands, other),
    );
    if (repeated) problems.set(row.number, "duplicate");
  });
  return problems;
}

/**
 * True when a group of `draft` holds a row core would refuse: Save waits for
 * it. This device's rows compare by the folder each opens (`landsHere`).
 */
export function listDraftBlocks<F extends string>(
  saved: DeviceGroups<F>,
  draft: DeviceGroups<F>,
  policy: FolderListPolicy<F>,
  hereId: DeviceId | null,
  fixedHere: readonly string[] = [],
  landsHere: LandsAt = ITSELF,
): boolean {
  return Object.entries(draft).some(([id, group]) => {
    const here = id === hereId;
    return (
      rowProblems(saved[id], group, policy, here ? fixedHere : [], here ? landsHere : ITSELF).size >
      0
    );
  });
}
