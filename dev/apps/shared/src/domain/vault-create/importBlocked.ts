import type { I18nKey } from "../../i18n/catalog";
import type { I18nParams } from "../../i18n/types";
import { RpcError } from "../core-rpc/errors";
import { formatBytes } from "../format/bytes";
import { VAULT_ERROR_CODES, type VaultErrorCode } from "../vault/errors/codes";
import type { ErrorMessage } from "../vault/errors/insufficientRam";

/**
 * How many lines an import's list names, as core's `IMPORT_BLOCKED_LIST_MAX`
 * (both test against `import-list.json`): the question before anything is
 * imported, or the files a copy left out. Every item is counted, so a folder
 * that fails throughout still answers with a list a window can hold.
 */
export const IMPORT_BLOCKED_LIST_MAX = 1000;

/**
 * Why an item cannot be imported (`details.items[].reason`). `name` is a drop's
 * alone, which Electron lists: the system's name for the item is not text, so
 * its path leads nowhere from there. The last three are an archive's: packed in
 * a way Upriv cannot open, locked with a password of its own, or damaged.
 */
export type ImportBlockReason =
  | "permission"
  | "missing"
  | "unreadable"
  | "special"
  | "link"
  | "too_large"
  | "name"
  | "unsupported"
  | "locked"
  | "damaged";

/** One line of an import's list. */
export interface ImportBlockedItem {
  /**
   * From the chosen file or folder, its own name first; an archive's file by
   * its path from the vault's top, as the archive names it.
   */
  path: string;
  reason: ImportBlockReason;
  /**
   * A folder none of whose files a copy got in: how many it held. Its reason
   * is the one most of them failed with. Absent on every other line.
   */
  files?: number;
}

/**
 * The items of an import's list. The question names what keeps items of a
 * chosen file or folder out before anything is imported; the end list names
 * the files a copy left out. Every item is counted, the first lines named in
 * path order.
 */
export interface ImportBlocked {
  count: number;
  items: ImportBlockedItem[];
  /** Nothing is left to import without them: the chosen item itself is one, or every file is. */
  whole: boolean;
}

/** An archive that unpacks to far more than its size. */
export interface ImportUnpacksLarge {
  /** The archive's own size, in bytes. */
  packed: number;
  /** What its files hold together, in bytes. */
  bytes: number;
  files: number;
}

/**
 * What an import asks before it imports anything, or what it left out, until
 * its window is closed. `refused`: some items cannot be imported, and the
 * person cancels or imports without them (a new vault, or a file manager drop
 * before its copy). `large`: the chosen archive unpacks to a lot of data, and
 * the person cancels or imports it anyway. `left_out`: the rest was imported,
 * and these failed on their way in. `stopped`: the person stopped the import,
 * and these had failed to read before the stop; `notReached` counts the files
 * the stop kept out, which no line names, and `removed` says the stop removed
 * the new vault, since no file got in.
 */
export type ImportBlockedReport =
  | {
      /** The vault the import was for. */
      vaultName: string;
      blocked: ImportBlocked;
      stage: "refused" | "left_out";
    }
  | {
      vaultName: string;
      /** The chosen archive. */
      fileName: string;
      large: ImportUnpacksLarge;
      stage: "large";
    }
  | {
      vaultName: string;
      blocked: ImportBlocked;
      stage: "stopped";
      notReached: number;
      removed: boolean;
    };

/** What the person answered to an import's questions. A second run carries every answer so far. */
export interface ImportAnswers {
  /** Import without the items that cannot be imported. */
  leaveOut?: boolean;
  /** Unpack an archive that grows a lot. */
  allowLarge?: boolean;
}

/** The copy of an import's window for its report. */
export interface ImportBlockedCopy {
  title: I18nKey;
  body: ErrorMessage;
  /** How many items the list holds; `null` when the window lists none. */
  count: ErrorMessage | null;
  /** The files a stop kept out, which no line names; `null` when none. */
  notReached: ErrorMessage | null;
  /**
   * The button that imports with the person's answer (`importAnswer`). `null`
   * leaves only Close: the import ended, or nothing is left to import.
   */
  proceed: I18nKey | null;
}

/** `one` for a count of 1, else `many` with the count; both take `params`. */
function countLine(
  count: number,
  one: I18nKey,
  many: I18nKey,
  params?: Record<string, string>,
): ErrorMessage {
  if (count !== 1) return { key: many, params: { ...params, count: String(count) } };
  return params ? { key: one, params } : { key: one };
}

/**
 * What an import's window says for `report`. Refused, the person cancels or
 * imports without the items, unless nothing is left without them. Large, the
 * person cancels or imports anyway, with the archive's sizes to judge by. Left
 * out, the rest is in the vault. Stopped, the window says so, and counts the
 * files the stop kept out; when the stop removed the new vault, it says that
 * too. Both ends of an import leave only Close.
 */
export function importBlockedCopy(report: ImportBlockedReport): ImportBlockedCopy {
  switch (report.stage) {
    case "refused": {
      const { count, whole } = report.blocked;
      return {
        title: "modal.import_blocked.title",
        body: { key: whole ? "modal.import_blocked.body_whole" : "modal.import_blocked.body" },
        count: countLine(count, "modal.import_blocked.count_one", "modal.import_blocked.count"),
        notReached: null,
        proceed: whole ? null : "modal.import_blocked.leave_out",
      };
    }
    case "large": {
      const { packed, bytes, files } = report.large;
      return {
        title: "modal.import_blocked.title_large",
        body: countLine(
          files,
          "modal.import_blocked.body_large_one",
          "modal.import_blocked.body_large",
          { name: report.fileName, packed: formatBytes(packed), unpacked: formatBytes(bytes) },
        ),
        count: null,
        notReached: null,
        proceed: "modal.import_blocked.import_anyway",
      };
    }
    case "left_out":
      return {
        title: "modal.import_blocked.title_left_out",
        body: { key: "modal.import_blocked.body_left_out" },
        count: countLine(
          report.blocked.count,
          "modal.import_blocked.count_left_out_one",
          "modal.import_blocked.count_left_out",
        ),
        notReached: null,
        proceed: null,
      };
    case "stopped":
      return {
        title: "modal.import_blocked.title_stopped",
        body: {
          key: report.removed
            ? "modal.import_blocked.body_stopped_removed"
            : "modal.import_blocked.body_stopped",
        },
        count: countLine(
          report.blocked.count,
          "modal.import_blocked.count_stopped_one",
          "modal.import_blocked.count_stopped",
        ),
        notReached:
          report.notReached > 0
            ? countLine(
                report.notReached,
                "modal.import_blocked.not_reached_one",
                "modal.import_blocked.not_reached",
              )
            : null,
        proceed: null,
      };
  }
}

export const IMPORT_BLOCK_REASON_I18N: Record<ImportBlockReason, I18nKey> = {
  permission: "modal.import_blocked.reason.permission",
  missing: "modal.import_blocked.reason.missing",
  unreadable: "modal.import_blocked.reason.unreadable",
  special: "modal.import_blocked.reason.special",
  link: "modal.import_blocked.reason.link",
  too_large: "modal.import_blocked.reason.too_large",
  name: "modal.import_blocked.reason.name",
  unsupported: "modal.import_blocked.reason.unsupported",
  locked: "modal.import_blocked.reason.locked",
  damaged: "modal.import_blocked.reason.damaged",
};

const REASONS: ReadonlySet<string> = new Set(Object.keys(IMPORT_BLOCK_REASON_I18N));

/** A reason Upriv does not know still blocks; it reads as unreadable. */
function parseReason(raw: unknown): ImportBlockReason {
  return typeof raw === "string" && REASONS.has(raw) ? (raw as ImportBlockReason) : "unreadable";
}

function parseItem(raw: unknown): ImportBlockedItem[] {
  if (typeof raw !== "object" || raw === null) return [];
  const { path, reason, files } = raw as Record<string, unknown>;
  if (typeof path !== "string" || !path) return [];
  const item: ImportBlockedItem = { path, reason: parseReason(reason) };
  if (typeof files === "number" && Number.isFinite(files) && files >= 1) {
    item.files = Math.floor(files);
  }
  return [item];
}

/** An import's list from its wire form, `{ count, items }`. */
function parseImportList(raw: unknown, whole: boolean): ImportBlocked {
  const body = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const items = (Array.isArray(body.items) ? body.items.flatMap(parseItem) : []).slice(
    0,
    IMPORT_BLOCKED_LIST_MAX,
  );
  const count =
    typeof body.count === "number" && Number.isFinite(body.count)
      ? Math.max(Math.floor(body.count), items.length)
      : items.length;
  return { count, items, whole };
}

/** The items the named lines of `blocked` do not cover, which a line under the list counts. */
export function importBlockedUnnamed(blocked: ImportBlocked): number {
  const named = blocked.items.reduce((sum, item) => sum + (item.files ?? 1), 0);
  return Math.max(0, blocked.count - named);
}

/**
 * Why a file could not be read on its way into an open vault
 * (`import_source_unreadable`, `details.reason`); `null` for any other error,
 * which is one of the vault.
 */
export function importSourceReason(error: unknown): ImportBlockReason | null {
  const details = errorDetails(error, VAULT_ERROR_CODES.IMPORT_SOURCE_UNREADABLE);
  return details && parseReason(details.reason);
}

/** What an error of `code` carries (empty when it carries nothing); `null` for any other error. */
function errorDetails(error: unknown, code: VaultErrorCode): Record<string, unknown> | null {
  if (!(error instanceof RpcError) || error.code !== code) return null;
  return typeof error.details === "object" && error.details !== null
    ? (error.details as Record<string, unknown>)
    : {};
}

/** The list an `import_blocked` error carries; `null` for any other error. */
export function parseImportBlocked(error: unknown): ImportBlocked | null {
  const details = errorDetails(error, VAULT_ERROR_CODES.IMPORT_BLOCKED);
  return details && parseImportList(details, details.whole === true);
}

/** The sizes an `import_unpacks_large` error carries; `null` for any other error. */
export function parseImportUnpacksLarge(error: unknown): ImportUnpacksLarge | null {
  const details = errorDetails(error, VAULT_ERROR_CODES.IMPORT_UNPACKS_LARGE);
  return (
    details && {
      packed: parseCount(details.packed),
      bytes: parseCount(details.bytes),
      files: parseCount(details.files),
    }
  );
}

/**
 * The question `error` asks about importing `fileName` into `vaultName`;
 * `null` for an error the person cannot answer.
 */
export function importQuestion(
  error: unknown,
  vaultName: string,
  fileName: string,
): ImportBlockedReport | null {
  const blocked = parseImportBlocked(error);
  if (blocked) return { vaultName, blocked, stage: "refused" };
  const large = parseImportUnpacksLarge(error);
  return large && { vaultName, fileName, large, stage: "large" };
}

/** What the person answers when the window of `report` proceeds. */
export function importAnswer(report: ImportBlockedReport): ImportAnswers {
  return report.stage === "large" ? { allowLarge: true } : { leaveOut: true };
}

/** The sizes of an `import_space_short` refusal; `null` for any other error. */
export function importSpaceShort(error: unknown): { needed: number; available: number } | null {
  const details = errorDetails(error, VAULT_ERROR_CODES.IMPORT_SPACE_SHORT);
  if (typeof details?.needed !== "number" || typeof details.available !== "number") return null;
  return { needed: details.needed, available: details.available };
}

/** The message of a refusal for room, with its sizes; `null` for any other error. */
export function importSpaceShortMessage(error: unknown): ErrorMessage | null {
  const space = importSpaceShort(error);
  return space
    ? {
        key: "toast.import_space_short",
        params: {
          needed: formatBytes(space.needed),
          available: formatBytes(space.available),
        },
      }
    : null;
}

/** `importSpaceShortMessage` translated with `t`; `null` for any other error. */
export function importSpaceShortText(
  error: unknown,
  t: (key: I18nKey, params?: I18nParams) => string,
): string | null {
  const message = importSpaceShortMessage(error);
  return message ? t(message.key, message.params) : null;
}

/**
 * The walk's items with `tooLarge` added: the files, by their path from the
 * chosen items, that are too large to go in (`too_large`).
 * `whole` once `left` files remain to import, since nothing could be
 * imported without them.
 */
export function withTooLarge(
  blocked: ImportBlocked | null,
  tooLarge: readonly string[],
  left: number,
): ImportBlocked | null {
  if (tooLarge.length === 0) return blocked;
  return importBlockedList(
    [
      ...(blocked?.items ?? []),
      ...tooLarge.map((path) => ({ path, reason: "too_large" as const })),
    ],
    (blocked?.count ?? 0) + tooLarge.length,
    (blocked?.whole ?? false) || left === 0,
  );
}

/** One file an import got into a vault. */
export interface ImportedFile {
  /** The path it took, from the vault's top. */
  path: string;
  /** Another program wrote to it while it was read, so it may hold parts of two versions. */
  changed: boolean;
}

/** {@link ImportedFile} from core's answer to one file; `null` when it names no path. */
export function parseImportedFile(raw: unknown): ImportedFile | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { path, changed } = raw as Record<string, unknown>;
  return typeof path === "string" && path ? { path, changed: changed === true } : null;
}

/** What an import's toast says of the files that got in. */
export interface ImportNotes {
  /**
   * Folders and files whose own name core made portable on the way in, each
   * counted once.
   */
  renamed: number;
  /**
   * Files another program wrote to while they were read, which may hold parts
   * of two versions.
   */
  changed: number;
}

/** How an import ended: one that filled a new vault, or one into a vault. */
export interface ImportEnding extends ImportNotes {
  /** Items the person chose to leave out, once they were named. */
  leftOut: number;
  /**
   * Files the copy had already failed to read: left out, and named. A stop
   * names those, and counts the files it kept out (`notReached`).
   */
  unreadable: ImportBlocked;
  /**
   * The files the person's stop kept out, not started or cut short: counted,
   * never named. Zero when the import was not stopped, or nothing counts
   * them (an archive).
   */
  notReached: number;
  /** The person stopped it: the vault holds the files that got in, and opens like any other. */
  stopped: boolean;
  /**
   * A stop of a new vault removed it because no file got in. False for an
   * import into a vault, and for a stop that kept the new vault.
   */
  removed: boolean;
}

/** A count from the wire: a missing or odd one is none. */
function parseCount(raw: unknown): number {
  return typeof raw === "number" && Number.isFinite(raw) ? Math.max(0, Math.floor(raw)) : 0;
}

/**
 * {@link ImportEnding} from an import's answer. A missing or odd `leftOut`,
 * `renamed`, `changed`, or `notReached` is none, a missing `unreadable` names nothing,
 * only `stopped: true` is a stop, and only `removed: true` says the new
 * vault was removed.
 */
export function parseImportEnding(answer: Record<string, unknown>): ImportEnding {
  const stopped = answer.stopped === true;
  return {
    leftOut: parseCount(answer.leftOut),
    renamed: parseCount(answer.renamed),
    changed: parseCount(answer.changed),
    unreadable: parseImportList(answer.unreadable, false),
    notReached: stopped ? parseCount(answer.notReached) : 0,
    stopped,
    removed: answer.removed === true,
  };
}

/** How the create of a new vault ended: its import, or a vault copied as it is. */
export interface CreateEnding extends ImportEnding {
  /**
   * The encrypted parts of a copied vault's files that were damaged where they
   * came from. Its first unlock marks the files they belong to.
   */
  partsDamaged: number;
  /** The backups beside a copied vault that did not come in. */
  backupsLeftOut: number;
}

/** {@link CreateEnding} from a create's answer. An empty one left nothing out. */
export function parseCreateEnding(answer: Record<string, unknown>): CreateEnding {
  return {
    ...parseImportEnding(answer),
    partsDamaged: parseCount(answer.partsDamaged),
    backupsLeftOut: parseCount(answer.backupsLeftOut),
  };
}

/**
 * The end window of an import into `vaultName` whose copy left files out:
 * the window lists them with only Close, as a stopped import when `ending`
 * is a stop. `null` when it left none out: a stop's count of the files it
 * kept out is in its toast.
 */
export function leftOutReport(
  vaultName: string,
  ending: Pick<ImportEnding, "unreadable" | "notReached" | "stopped" | "removed">,
): ImportBlockedReport | null {
  const blocked = ending.unreadable;
  if (blocked.count === 0) return null;
  return ending.stopped
    ? {
        vaultName,
        blocked,
        stage: "stopped",
        notReached: ending.notReached,
        removed: ending.removed,
      }
    : { vaultName, blocked, stage: "left_out" };
}

/** The files a stopped import did not get in: those it kept out, and those it failed to read. */
export function importStoppedOutCount(ending: Pick<ImportEnding, "unreadable" | "notReached">) {
  return ending.notReached + ending.unreadable.count;
}

/**
 * The sentence a stopped import's toast ends with: how many files did not get
 * in; empty when none.
 */
export function importStoppedOutText(
  count: number,
  t: (key: I18nKey, params?: I18nParams) => string,
): string {
  if (count === 0) return "";
  return count === 1
    ? t("toast.import_not_in_one")
    : t("toast.import_not_in", { count: String(count) });
}

/**
 * What an import's toast ends with: how many names core made portable on the
 * way in, and how many files changed while they were read; empty when none.
 */
export function importNotesText(
  { renamed, changed }: ImportNotes,
  t: (key: I18nKey, params?: I18nParams) => string,
): string {
  const parts: string[] = [];
  if (renamed === 1) parts.push(t("toast.import_renamed_one"));
  if (renamed > 1) parts.push(t("toast.import_renamed", { count: String(renamed) }));
  if (changed === 1) parts.push(t("toast.import_changed_one"));
  if (changed > 1) parts.push(t("toast.import_changed", { count: String(changed) }));
  return parts.join(" ");
}

/** Every item an import left out: those the person chose to, and those its copy could not read. */
export function importLeftOutCount(ending: ImportEnding): number {
  return ending.leftOut + ending.unreadable.count;
}

/** The folders above `path`, from the top down: `a/b/c.txt` has `a` and `a/b`. */
function foldersAbove(path: string): string[] {
  const parts = path.split("/");
  return parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join("/"));
}

/** The reason most of `reasons` share; the earliest of them on a tie. */
function mostCommon(reasons: readonly ImportBlockReason[]): ImportBlockReason {
  const counts = new Map<ImportBlockReason, number>();
  for (const reason of reasons) counts.set(reason, (counts.get(reason) ?? 0) + 1);
  let best: ImportBlockReason = reasons[0] ?? "unreadable";
  for (const [reason, count] of counts) {
    if (count > (counts.get(best) ?? 0)) best = reason;
  }
  return best;
}

/**
 * The end list of a copy the apps ran (the file manager's batch, a phone's
 * picked folder), in the lines core answers with. `planned` holds every file
 * the batch meant to import and `failed` the ones it left out, by their path
 * from the chosen items. The highest folder none of whose files got in is one
 * line, with how many files it held and the reason most of them failed with;
 * every other file left out is its own line.
 */
export function importLeftOutList(
  planned: readonly string[],
  failed: readonly ImportBlockedItem[],
): ImportBlocked {
  const held = new Map<string, number>();
  for (const path of planned) {
    for (const folder of foldersAbove(path)) held.set(folder, (held.get(folder) ?? 0) + 1);
  }
  const lost = new Map<string, number>();
  for (const item of failed) {
    for (const folder of foldersAbove(item.path)) lost.set(folder, (lost.get(folder) ?? 0) + 1);
  }
  const emptyFolders = new Map<string, ImportBlockReason[]>();
  const lines: ImportBlockedItem[] = [];
  for (const item of failed) {
    const folder = foldersAbove(item.path).find((above) => lost.get(above) === held.get(above));
    if (folder === undefined) {
      lines.push({ path: item.path, reason: item.reason });
      continue;
    }
    const reasons = emptyFolders.get(folder);
    if (reasons) reasons.push(item.reason);
    else emptyFolders.set(folder, [item.reason]);
  }
  for (const [folder, reasons] of emptyFolders) {
    lines.push({ path: folder, reason: mostCommon(reasons), files: reasons.length });
  }
  return importBlockedList(lines, failed.length, false);
}

/**
 * Blocked items found outside core, in the shape core answers with: `count`
 * of them (at least the ones given), the first
 * {@link IMPORT_BLOCKED_LIST_MAX} named in path order.
 */
export function importBlockedList(
  found: readonly ImportBlockedItem[],
  count: number,
  whole: boolean,
): ImportBlocked {
  const items = [...found]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .slice(0, IMPORT_BLOCKED_LIST_MAX);
  return { count: Math.max(count, found.length), items, whole };
}
