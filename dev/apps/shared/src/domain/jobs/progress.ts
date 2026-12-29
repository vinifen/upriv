import type { I18nKey } from "../../i18n/catalog";
import type { I18nParams } from "../../i18n/types";
import { formatBytes } from "../format/bytes";

/** How many bytes a job moved, of how many. */
export interface JobBytes {
  bytesDone: number;
  /** `0` until the job has measured its work. */
  bytesTotal: number;
}

/** What a job made of steps does now (`job_status` `step`). */
export const JOB_STEPS = [
  "unlocking",
  "backing_up",
  "applying_effort",
  "rewriting_files",
  "finishing",
  "updating_key_copies",
  "updating_sizes",
  "checking_files",
  "overwriting_keys",
  "overwriting_all",
  "removing",
  "importing",
] as const;

export type JobStep = (typeof JOB_STEPS)[number];

/** How far a running job got (`job_status`). */
export interface JobProgress extends JobBytes {
  filesDone?: number;
  /** False once the job is in its last step: a stop is refused from then on. */
  stoppable: boolean;
  /** The step a job made of steps is in; `null` or absent for one that has none. */
  step?: JobStep | null;
}

function parseJobStep(raw: unknown): JobStep | null {
  return typeof raw === "string" && (JOB_STEPS as readonly string[]).includes(raw)
    ? (raw as JobStep)
    : null;
}

/**
 * Wire `job_status`. `null` before the job started (it waits for its lane) and
 * once it ended; the request's own reply tells the two apart.
 */
export function parseJobStatus(raw: unknown): JobProgress | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as {
    running?: unknown;
    filesDone?: unknown;
    bytesDone?: unknown;
    bytesTotal?: unknown;
    stoppable?: unknown;
    step?: unknown;
  };
  if (record.running !== true) return null;
  const bytesDone = typeof record.bytesDone === "number" ? record.bytesDone : 0;
  const bytesTotal = typeof record.bytesTotal === "number" ? record.bytesTotal : 0;
  return {
    ...(typeof record.filesDone === "number" ? { filesDone: record.filesDone } : {}),
    bytesDone,
    bytesTotal,
    stoppable: record.stoppable !== false,
    step: parseJobStep(record.step),
  };
}

/** One step's share of a multi-step job's progress bar. */
export interface JobProgressStage {
  step: JobStep;
  /** Relative share of the bar (stages are normalized by their sum). */
  weight: number;
  /**
   * True for steps that count `bytesDone` / `bytesTotal`: while still
   * measuring (`bytesTotal === 0`), the bar sits at the start of this stage
   * so it never steps backwards once byte counting begins.
   */
  measured?: boolean;
}

/** Password change with Back up first on. */
export const PASSWORD_CHANGE_PROGRESS_STAGES: readonly JobProgressStage[] = [
  { step: "unlocking", weight: 8 },
  { step: "backing_up", weight: 28, measured: true },
  { step: "applying_effort", weight: 8 },
  { step: "rewriting_files", weight: 40, measured: true },
  { step: "finishing", weight: 4 },
  { step: "updating_key_copies", weight: 12, measured: true },
];

/** Password change with Back up first off. */
export const PASSWORD_CHANGE_NO_BACKUP_PROGRESS_STAGES: readonly JobProgressStage[] = [
  { step: "unlocking", weight: 10 },
  { step: "applying_effort", weight: 10 },
  { step: "rewriting_files", weight: 60, measured: true },
  { step: "finishing", weight: 5 },
  { step: "updating_key_copies", weight: 15, measured: true },
];

/** Finish of a password change left unfinished by a crash. */
export const PASSWORD_FINISH_PROGRESS_STAGES: readonly JobProgressStage[] = [
  { step: "unlocking", weight: 12 },
  { step: "rewriting_files", weight: 64, measured: true },
  { step: "finishing", weight: 6 },
  { step: "updating_key_copies", weight: 18, measured: true },
];

/** Unlock effort change. */
export const KDF_CHANGE_PROGRESS_STAGES: readonly JobProgressStage[] = [
  { step: "unlocking", weight: 22 },
  { step: "applying_effort", weight: 28 },
  { step: "finishing", weight: 6 },
  { step: "updating_key_copies", weight: 44, measured: true },
];

/** Storage change. */
export const STORAGE_CHANGE_PROGRESS_STAGES: readonly JobProgressStage[] = [
  { step: "unlocking", weight: 60 },
  { step: "finishing", weight: 40 },
];

/**
 * Whole percent done, or `null` while indeterminate.
 * When `stages` is passed, maps the current step and its byte progress onto a
 * single 0..100 bar across all steps of the job.
 */
export function jobProgressPercent(
  progress: JobProgress | JobBytes | null,
  stages?: readonly JobProgressStage[],
): number | null {
  if (!progress) return null;
  if (stages && stages.length > 0) {
    const step = "step" in progress ? (progress.step ?? null) : null;
    if (!step) return null;
    const index = stages.findIndex((stage) => stage.step === step);
    if (index < 0) return null;
    const totalWeight = stages.reduce((sum, stage) => sum + stage.weight, 0);
    if (totalWeight <= 0) return null;
    let before = 0;
    for (let i = 0; i < index; i += 1) before += stages[i].weight;
    const stage = stages[index];
    const within =
      progress.bytesTotal > 0
        ? Math.min(1, Math.max(0, progress.bytesDone / progress.bytesTotal))
        : stage.measured
          ? 0
          : 0.5;
    const ratio = Math.min(1, Math.max(0, (before + stage.weight * within) / totalWeight));
    return Math.floor(ratio * 100);
  }
  if (progress.bytesTotal <= 0) return null;
  const ratio = Math.min(1, Math.max(0, progress.bytesDone / progress.bytesTotal));
  return Math.floor(ratio * 100);
}

/**
 * Every byte is copied and the job is still running: it is flushing the file
 * to disk, checking it, and moving it into place.
 */
export function jobProgressFinishing(progress: JobBytes | null): boolean {
  return progress !== null && progress.bytesTotal > 0 && progress.bytesDone >= progress.bytesTotal;
}

/** The lines a running job shows. `copying` takes `{done}` and `{total}`. */
export interface JobProgressCopy {
  measuring: I18nKey;
  copying: I18nKey;
  finishing: I18nKey;
}

/**
 * The lines of a job made of steps: whatever its bar measures, the line
 * names the step it is in (`job.step.*`), and `before` until core says one.
 */
export function jobStepCopy(progress: JobProgress | null, before: I18nKey): JobProgressCopy {
  const key: I18nKey = progress?.step ? `job.step.${progress.step}` : before;
  return { measuring: key, copying: key, finishing: key };
}

/** What a running job shows now: still measuring, the bytes done of the total, or finishing. */
export function jobProgressLine(
  progress: JobBytes | null,
  copy: JobProgressCopy,
): { key: I18nKey; params?: I18nParams } {
  if (jobProgressFinishing(progress)) return { key: copy.finishing };
  if (progress && progress.bytesTotal > 0) {
    return {
      key: copy.copying,
      params: { done: formatBytes(progress.bytesDone), total: formatBytes(progress.bytesTotal) },
    };
  }
  return { key: copy.measuring };
}
