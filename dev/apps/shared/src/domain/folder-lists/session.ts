import { orderHere, sameOrder } from "./order";
import type { Choice, DeviceGroups, DeviceId, FolderListPolicy, FolderRow } from "./types";

/**
 * The choice of this run of Upriv, which goes before a list's order until
 * Upriv closes. A draft changes it as the cards do, and Save sends it.
 */

/** A choice of this run as core holds it, with the path of the row it names. */
export interface SessionPick {
  choice: number | string;
  path: string | null;
}

/** What a draft did to the choice of this run. */
export interface SessionEdit<F extends string> {
  /** `null` gives the list back to its order. */
  choice: Choice<F> | null;
  /** Only cards moved: `choice` is the folder in use, which a new order alone keeps. */
  kept?: true;
}

/** This device's part of a list: every choice in its order, and its rows. */
export interface ListHere<F extends string> {
  order: readonly Choice<F>[];
  rows: readonly FolderRow[];
}

export function listHere<F extends string>(
  groups: DeviceGroups<F>,
  hereId: DeviceId | null,
  policy: FolderListPolicy<F>,
): ListHere<F> {
  const rows = hereId ? groups[hereId]?.rows : undefined;
  return { order: orderHere(groups, hereId, policy), rows: rows ?? [] };
}

/** The path of the row `choice` names; `null` for a fixed choice and a row not there. */
export function pathHere<F extends string>(
  { rows }: Pick<ListHere<F>, "rows">,
  choice: Choice<F>,
): string | null {
  return rows.find((row) => row.number === choice)?.path.trim() ?? null;
}

/** The choice core holds for this run, while the saved list has it with the same path. */
export function heldChoice<F extends string>(
  pick: SessionPick | null,
  saved: ListHere<F>,
): Choice<F> | null {
  const choice = saved.order.find((other) => other === pick?.choice) ?? null;
  return choice !== null && pathHere(saved, choice) === pick?.path ? choice : null;
}

/** `order` with the choice of this run before every other. */
export function sessionOrder<F extends string>(
  order: readonly Choice<F>[],
  choice: Choice<F> | null,
): readonly Choice<F>[] {
  return choice === null ? order : [choice, ...order.filter((other) => other !== choice)];
}

/**
 * The choice of this run once the draft is saved; `null` while the order
 * decides: none was made, its card left the list, or it is the first one. A
 * folder just added and put first is the one to use, whatever moved.
 */
export function sessionChoice<F extends string>(
  edit: SessionEdit<F> | undefined,
  held: Choice<F> | null,
  saved: ListHere<F>,
  draft: ListHere<F>,
): Choice<F> | null {
  const [first] = draft.order;
  const added = typeof first === "number" && !saved.rows.some((row) => row.number === first);
  let choice = held;
  if (edit && !(edit.kept && sameOrder(saved.order, draft.order))) {
    choice = edit.kept && added ? null : edit.choice;
  }
  return choice !== null && choice !== first && draft.order.includes(choice) ? choice : null;
}

/** What a save sends core: a choice, `null` to give up the one it holds, or nothing. */
export function sessionChange<F extends string>(
  choice: Choice<F> | null,
  held: Choice<F> | null,
  saved: ListHere<F>,
  draft: ListHere<F>,
): SessionPick | null | undefined {
  if (choice === null) return held === null ? undefined : null;
  const path = pathHere(draft, choice);
  return choice === held && path === pathHere(saved, choice) ? undefined : { choice, path };
}
