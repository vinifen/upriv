import type {
  Choice,
  DeviceGroup,
  DeviceGroups,
  DeviceId,
  FolderListPolicy,
  FolderRow,
} from "./types";

/**
 * The order of a list, the one thing that says which folder is used: the
 * first choice whose folder works.
 */

/**
 * `order` with every choice of the list in its place, by core's rule
 * (`list-order-cases.json`): the first of each choice it names, then every
 * row it does not name after its last row (at the top when it names none),
 * then every fixed choice that always has a place at the end. A row that is
 * not in `rows` goes.
 */
export function settledOrder<F extends string>(
  order: readonly Choice<F>[],
  rows: readonly Pick<FolderRow, "number">[],
  policy: FolderListPolicy<F>,
): Choice<F>[] {
  const numbers = new Set(rows.map((row) => row.number));
  const settled = [...new Set(order)].filter(
    (choice) => typeof choice !== "number" || numbers.has(choice),
  );
  const unplaced = rows.map((row) => row.number).filter((number) => !settled.includes(number));
  const afterTheRows = settled.reduce<number>(
    (after, choice, index) => (typeof choice === "number" ? index + 1 : after),
    0,
  );
  settled.splice(afterTheRows, 0, ...unplaced);
  const missing = policy.fixed.filter(
    (choice) => choice !== policy.optional && !settled.includes(choice),
  );
  return [...settled, ...missing];
}

/** The same choices in the same places. */
export function sameOrder<F extends string>(
  a: readonly Choice<F>[],
  b: readonly Choice<F>[],
): boolean {
  return a.length === b.length && a.every((choice, index) => choice === b[index]);
}

/** `group` with every choice in its place, and its rows in the order's own order. */
export function settleGroup<F extends string>(
  group: DeviceGroup<F>,
  policy: FolderListPolicy<F>,
): DeviceGroup<F> {
  const order = settledOrder(group.order, group.rows, policy);
  const rows = [...group.rows].sort((a, b) => order.indexOf(a.number) - order.indexOf(b.number));
  return { ...group, order, rows };
}

/** Every choice this device may use, first to last: its group's order, or the list's own. */
export function orderHere<F extends string>(
  groups: DeviceGroups<F>,
  hereId: DeviceId | null,
  policy: FolderListPolicy<F>,
): readonly Choice<F>[] {
  return (hereId ? groups[hereId]?.order : undefined) ?? settledOrder([], [], policy);
}

/** The first choice of this device's order; `null` for a list that holds none. */
export function firstHere<F extends string>(
  groups: DeviceGroups<F>,
  hereId: DeviceId | null,
  policy: FolderListPolicy<F>,
): Choice<F> | null {
  return orderHere(groups, hereId, policy)[0] ?? null;
}

/** Which choice a list leads to now. */
export type UsedChoice<F extends string> =
  | { state: "found"; choice: Choice<F> }
  /** A folder above the next that works still has no answer. */
  | { state: "checking" }
  /** No folder of the list works, or it holds none. */
  | { state: "none" };

/**
 * The first choice of `order` that works, as core picks it. `works` answers
 * `null` while a folder's check runs.
 */
export function usedChoice<F extends string>(
  order: readonly Choice<F>[],
  works: (choice: Choice<F>) => boolean | null,
): UsedChoice<F> {
  for (const choice of order) {
    const answer = works(choice);
    if (answer === null) return { state: "checking" };
    if (answer) return { state: "found", choice };
  }
  return { state: "none" };
}
