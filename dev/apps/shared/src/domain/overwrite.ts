import type { I18nKey } from "../i18n/catalog";
import type { ChosenKind } from "./chosen-items";
import type { JobProgressCopy } from "./jobs";

export interface Original {
  /** Empty when Upriv cannot reach what was picked: only its `label` is known. */
  path: string;
  label: string;
  kind: ChosenKind;
  release?: () => void;
}

/** Why an item stays as it is. Only what stands in the way of the work. */
export const OVERWRITE_REASON_I18N = {
  permission: "overwrite.reason.permission",
  read_only: "overwrite.reason.read_only",
  missing: "overwrite.reason.missing",
  in_use: "overwrite.reason.in_use",
  in_use_by_upriv: "overwrite.reason.in_use_by_upriv",
  special: "overwrite.reason.special",
  other_drive: "overwrite.reason.other_drive",
  home: "overwrite.reason.home",
  changed: "overwrite.reason.changed",
  no_space: "overwrite.reason.no_space",
  unreadable: "overwrite.reason.unreadable",
} as const satisfies Record<string, I18nKey>;

const REASONS: ReadonlySet<string> = new Set(Object.keys(OVERWRITE_REASON_I18N));

export interface OverwriteFailure {
  root: number;
  relative: string;
  folder: boolean;
  retained: string | null;
  reason: keyof typeof OVERWRITE_REASON_I18N;
}

export interface OverwriteReport {
  confirmation: string;
  /** Everything the pass deletes: files, folders, and names. */
  entries: number;
  /** Files whose content is overwritten. */
  files: number;
  bytes: number;
  /** Links and other items with no content of their own. */
  names: number;
  /** Files with another name outside the selection. */
  linked: number;
  removed: number;
  /** What stays as it is, with why. */
  failures: OverwriteFailure[];
  /** Where the selection holds vaults or backups of Upriv. */
  upriv: { root: number; relative: string }[];
  stopped: boolean;
  items: { folder: boolean; bytes: number }[];
}

export const OVERWRITE_PROGRESS: JobProgressCopy = {
  measuring: "job.step.checking_files",
  copying: "overwrite.progress",
  finishing: "overwrite.verifying",
};

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPlace(value: { root?: unknown; relative?: unknown } | null, roots: number): boolean {
  return count(value?.root) && value.root < roots && typeof value.relative === "string";
}

export function parseOverwriteReport(raw: unknown, roots: number): OverwriteReport {
  const row = raw as Partial<OverwriteReport> | null;
  if (
    !row ||
    typeof row.confirmation !== "string" ||
    !/^sha256:[a-f0-9]{64}$/.test(row.confirmation) ||
    !count(row.entries) ||
    !count(row.files) ||
    !count(row.bytes) ||
    !count(row.names) ||
    !count(row.linked) ||
    !count(row.removed) ||
    row.removed > row.files ||
    !Array.isArray(row.failures) ||
    row.failures.some(
      (item) =>
        !isPlace(item, roots) ||
        typeof item.folder !== "boolean" ||
        (item.retained !== null && typeof item.retained !== "string") ||
        !REASONS.has(item.reason),
    ) ||
    !Array.isArray(row.upriv) ||
    row.upriv.some((place) => !isPlace(place, roots)) ||
    typeof row.stopped !== "boolean" ||
    !Array.isArray(row.items) ||
    row.items.length !== roots ||
    row.items.some((item) => typeof item?.folder !== "boolean" || !count(item.bytes))
  ) {
    throw new Error("Invalid overwrite report");
  }
  return row as OverwriteReport;
}
