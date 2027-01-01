import { formatIsoDate, type DateFormat } from "../format/datetime";
import type { I18nKey } from "../../i18n/catalog";
import type { I18nParams } from "../../i18n/types";
import { parseDeviceRef } from "../device";
import type {
  PlainCloseSummary,
  PlainFolderClass,
  PlainFolderStatus,
  PlainHeldFiles,
  PlainLeftover,
  PlainRecord,
  PlainRecordState,
  PlainWipe,
} from "./types";

const FOLDER_CLASSES = new Set<PlainFolderClass>(["local", "removable", "network", "cloud"]);
const RECORD_STATES = new Set<PlainRecordState>([
  "leftover",
  "gone",
  "away",
  "elsewhere",
  "too_new",
]);

function finite(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function record(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null) return null;
  return value as Record<string, unknown>;
}

export function parseFolderClass(value: unknown): PlainFolderClass | null {
  return typeof value === "string" && FOLDER_CLASSES.has(value as PlainFolderClass)
    ? (value as PlainFolderClass)
    : null;
}

/** The plain-text folders on record for a vault row (`plainRecords` of `vault_list`). */
export function parsePlainRecords(raw: unknown): PlainRecord[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item) => {
    const body = record(item);
    const device = body ? parseDeviceRef(body.device, body.system) : null;
    if (
      !body ||
      !device ||
      typeof body.path !== "string" ||
      typeof body.token !== "string" ||
      typeof body.state !== "string" ||
      !RECORD_STATES.has(body.state as PlainRecordState)
    ) {
      return [];
    }
    return [
      {
        device,
        path: body.path,
        token: body.token,
        state: body.state as PlainRecordState,
      },
    ];
  });
}

/**
 * The record that keeps the vault from opening on this device: a folder this
 * device cannot reach, or one a newer Upriv marked. The row names its device
 * and its drive, with Retry and Forget.
 */
export function unreachablePlainRecord(records: readonly PlainRecord[]): PlainRecord | null {
  return records.find((one) => one.state !== "leftover" && one.state !== "gone") ?? null;
}

/** The row's line for a record `unreachablePlainRecord` found. */
export function unreachablePlainRecordI18nKey(record: PlainRecord): I18nKey {
  switch (record.state) {
    case "elsewhere":
      return "plain.record.elsewhere";
    case "too_new":
      return "plain.record.too_new";
    default:
      return "plain.record.away";
  }
}

export function parsePlainLeftover(raw: unknown): PlainLeftover | null {
  if (raw === null) return null;
  const body = record(raw);
  if (!body || typeof body.path !== "string") return null;
  return {
    path: body.path,
    createdAt: typeof body.createdAt === "string" ? body.createdAt : "",
    found: body.found === true,
    files: finite(body.files),
    bytes: finite(body.bytes),
  };
}

/**
 * The recovery window's line on a leftover plain-text folder: it names the
 * time the folder was made when its record says.
 */
export function plainLeftoverHint(
  name: string,
  leftover: PlainLeftover | null | undefined,
  dateFormat: DateFormat,
): { key: I18nKey; params: I18nParams } {
  const createdAt = leftover?.createdAt ?? "";
  if (!createdAt) return { key: "recovery.hint_plain_undated", params: { name } };
  const since = formatIsoDate(createdAt, dateFormat);
  return { key: "recovery.hint_plain", params: { name, since } };
}

export function parsePlainWipe(raw: unknown): PlainWipe {
  const body = record(raw);
  return { wiped: finite(body?.wiped), kept: finite(body?.kept) };
}

export function parsePlainCloseSummary(raw: unknown): PlainCloseSummary | null {
  const body = record(raw);
  if (!body) return null;
  const totals = record(body.totals) ?? {};
  return {
    saved: finite(body.saved),
    conflicts: finite(body.conflicts),
    held: finite(body.held),
    removed: finite(body.removed),
    kept: finite(body.kept),
    leftover: body.leftover === true,
    folderMissing: body.folderMissing === true,
    totals: {
      added: finite(totals.added),
      changed: finite(totals.changed),
      removed: finite(totals.removed),
    },
    backupPinned: body.backupPinned === true,
  };
}

function parseHeldFiles(raw: unknown): PlainHeldFiles {
  const body = record(raw);
  const paths = Array.isArray(body?.paths) ? body.paths : [];
  return {
    count: finite(body?.count),
    paths: paths.filter((path): path is string => typeof path === "string"),
  };
}

export function parsePlainFolderStatus(raw: unknown): PlainFolderStatus {
  const body = record(raw);
  return {
    removed: parseHeldFiles(body?.heldRemoved),
    shrunk: parseHeldFiles(body?.heldShrunk),
    missing: record(body?.last)?.folderMissing === true,
  };
}

/** Long enough to read what happened to a vault's folder, and what to do. */
export const PLAIN_TOAST_MS = 15_000;

/** What a close says about the folder it left, the most important thing first. */
export function plainCloseToast(
  name: string,
  summary: PlainCloseSummary | null,
): { key: I18nKey; params: I18nParams } | null {
  if (!summary) return null;
  if (summary.kept > 0) {
    return { key: "plain.close.kept", params: { name, count: String(summary.kept) } };
  }
  if (summary.folderMissing) return { key: "plain.close.missing", params: { name } };
  if (summary.held === 1) return { key: "plain.close.held_one", params: { name } };
  if (summary.held > 0) {
    return { key: "plain.close.held", params: { name, count: String(summary.held) } };
  }
  return null;
}

/**
 * The warning beside a plain-text folder that may leave this computer, in the
 * unlock window and the Storage screen's note. Local needs none.
 */
export function plainFolderClassI18nKey(folderClass: PlainFolderClass): I18nKey | null {
  switch (folderClass) {
    case "local":
      return null;
    case "removable":
      return "plain.folder_class.removable";
    case "network":
      return "plain.folder_class.network";
    case "cloud":
      return "plain.folder_class.cloud";
  }
}
