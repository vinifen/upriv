import type { Choice, FolderListPolicy } from "./types";

/**
 * What a folder can do right now (core `FolderState`). Every state but `ok`
 * is a failure of the folder itself, the kind that moves Upriv on to the
 * list's next choice.
 */
export type FolderState =
  | "ok"
  | "missing"
  /**
   * The row's folder answers, and the folder Upriv made in it is gone: its
   * drive is away, or somebody deleted the folder. Upriv makes none in its
   * place until the person takes the row off and adds the folder again.
   */
  | "upriv_folder_gone"
  | "not_responding"
  /** The data folder there answers, and something of it cannot be read. */
  | "unreadable"
  | "no_permission"
  | "no_room"
  | "file_too_large"
  | "unsupported"
  | "names_unsupported"
  | "refused"
  | "deleting"
  | "other";

const FOLDER_STATES = new Set<FolderState>([
  "ok",
  "missing",
  "upriv_folder_gone",
  "not_responding",
  "unreadable",
  "no_permission",
  "no_room",
  "file_too_large",
  "unsupported",
  "names_unsupported",
  "refused",
  "deleting",
  "other",
]);

export function parseFolderState(raw: unknown): FolderState {
  return typeof raw === "string" && FOLDER_STATES.has(raw as FolderState)
    ? (raw as FolderState)
    : "other";
}

/** Which list a switch happened in. */
export type SwitchList = "data_folder" | "unlocked_folder" | "backup_folder";

/**
 * The folder does not answer, so nothing says what it holds: its drive is
 * away, or stuck.
 */
export function isAway(state: FolderState): boolean {
  return state === "missing" || state === "upriv_folder_gone" || state === "not_responding";
}

/**
 * A choice as core names it. A row comes with its place in the order its list
 * saves, from 1, and its saved path, which name it while it has no name.
 */
export type ChoiceName =
  | { kind: "row"; number: number; place: number; name: string; path: string }
  | { kind: "fixed"; choice: string };

/** The first choice of a list, and why its folder is not the one used. */
export interface SkippedChoice {
  choice: ChoiceName;
  reason: FolderState;
}

/** The folder in use is not the one used last time. */
export interface FolderSwitch {
  list: SwitchList;
  /** The vault, for a folder of one vault. */
  vault?: string;
  /** The choice in use now. */
  to: ChoiceName;
  /** `null` when `to` is the first choice, in use again. */
  skipped: SkippedChoice | null;
  /** Where the folder of `to` is, when its drive has another letter or mount point. */
  foundAt?: string;
}

/** A choice as core names it; `null` when it is not one. */
export function parseChoiceName(raw: unknown): ChoiceName | null {
  if (typeof raw !== "object" || raw === null) return null;
  const body = raw as Record<string, unknown>;
  if (
    body.kind === "row" &&
    typeof body.number === "number" &&
    typeof body.place === "number" &&
    typeof body.name === "string" &&
    typeof body.path === "string"
  ) {
    return {
      kind: "row",
      number: body.number,
      place: body.place,
      name: body.name,
      path: body.path,
    };
  }
  if (body.kind === "fixed" && typeof body.choice === "string") {
    return { kind: "fixed", choice: body.choice };
  }
  return null;
}

/** The choice of a list that core names. */
export function choiceOfName<F extends string>(
  name: ChoiceName,
  policy: FolderListPolicy<F>,
): Choice<F> | null {
  if (name.kind === "row") return name.number;
  return policy.fixed.find((choice) => choice === name.choice) ?? null;
}

/** A first choice core passed over; `null` when it is not one. */
export function parseSkipped(raw: unknown): SkippedChoice | null {
  if (typeof raw !== "object" || raw === null) return null;
  const body = raw as Record<string, unknown>;
  const choice = parseChoiceName(body.choice);
  return choice && { choice, reason: parseFolderState(body.reason) };
}

/** One switch, or `null`. */
export function parseSwitch(raw: unknown): FolderSwitch | null {
  if (typeof raw !== "object" || raw === null) return null;
  const body = raw as Record<string, unknown>;
  const to = parseChoiceName(body.to);
  const list = body.list;
  if (!to || (list !== "data_folder" && list !== "unlocked_folder" && list !== "backup_folder")) {
    return null;
  }
  return {
    list,
    ...(typeof body.vault === "string" ? { vault: body.vault } : {}),
    to,
    skipped: parseSkipped(body.skipped),
    ...(typeof body.foundAt === "string" ? { foundAt: body.foundAt } : {}),
  };
}
