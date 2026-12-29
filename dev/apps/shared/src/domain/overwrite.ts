import type { JobProgressCopy } from "./jobs";

export interface Original {
  path: string;
  label: string;
  release?: () => void;
}

export interface OverwriteReport {
  confirmation: string;
  files: number;
  bytes: number;
  removed: number;
  failures: { root: number; relative: string; folder: boolean; retained: string | null }[];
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

export function parseOverwriteReport(raw: unknown, roots: number): OverwriteReport {
  const row = raw as Partial<OverwriteReport> | null;
  if (
    !row ||
    typeof row.confirmation !== "string" ||
    !/^sha256:[a-f0-9]{64}$/.test(row.confirmation) ||
    !count(row.files) ||
    !count(row.bytes) ||
    !count(row.removed) ||
    row.removed > row.files ||
    !Array.isArray(row.failures) ||
    row.failures.some(
      (item) =>
        !count(item?.root) ||
        item.root >= roots ||
        typeof item.relative !== "string" ||
        typeof item.folder !== "boolean" ||
        (item.retained !== null && typeof item.retained !== "string"),
    ) ||
    typeof row.stopped !== "boolean" ||
    !Array.isArray(row.items) ||
    row.items.length !== roots ||
    row.items.some((item) => typeof item?.folder !== "boolean" || !count(item.bytes))
  ) {
    throw new Error("Invalid overwrite report");
  }
  return row as OverwriteReport;
}
