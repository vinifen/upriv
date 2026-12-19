import { parseJobStatus, type JobProgress } from "../jobs/progress";
import { delayMs } from "../timing/delay";

/**
 * Step of a running close: the seal, the overwrite of what the vault let go
 * of (with no key in RAM), then the backup.
 */
export type VaultClosePhase = "flush" | "erase" | "rotate" | "backup";

/**
 * `vault_close_phase`: where one vault's close stands. `open` is core still
 * holding the session with no close started; `closed` is no session and no
 * close. While the close writes its backup, `progress` is how far the zip
 * got, as `job_status` reports a job (`null` before it measured).
 */
export type VaultCloseState =
  | { state: "open" }
  | { state: "closing"; phase: "flush" | "erase" | "rotate" }
  | { state: "closing"; phase: "backup"; progress: JobProgress | null }
  | { state: "closed" };

export const CLOSE_PHASE_POLL_MS = 400;

/**
 * How often an import into a vault asks how its close stands: the import may
 * run for hours before its close, so it asks as often as a job's progress.
 */
export const IMPORT_CLOSE_PHASE_POLL_MS = 1_000;

/** `null` when the answer is not one. */
export function parseVaultCloseState(raw: unknown): VaultCloseState | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { state, phase, progress } = raw as {
    state?: unknown;
    phase?: unknown;
    progress?: unknown;
  };
  if (state === "open" || state === "closed") return { state };
  if (state !== "closing") return null;
  if (phase === "flush" || phase === "erase" || phase === "rotate") return { state, phase };
  if (phase === "backup") return { state, phase, progress: parseJobStatus(progress) };
  return null;
}

/** `vault_close_hurry` result: true when a close was running to hear it. */
export function parseVaultCloseHurry(raw: unknown): boolean {
  return typeof raw === "object" && raw !== null && (raw as { running?: unknown }).running === true;
}

/**
 * Tell a close to hurry until one running hears it, or `wanted` ends. A close
 * still waiting in the queue has not started, so it is asked again. A failed
 * call counts as not heard.
 */
export async function askCloseToHurry(
  hurry: () => Promise<boolean>,
  wanted: () => boolean,
  pollMs: number = CLOSE_PHASE_POLL_MS,
): Promise<void> {
  while (wanted()) {
    const heard = await hurry().catch(() => false);
    if (heard) return;
    await delayMs(pollMs);
  }
}

/** What a running close tells its watcher. */
export interface ClosePhaseEvents {
  /**
   * The close overwrites what the vault let go of: at each read while it
   * does. A watcher that shows no step leaves it out.
   */
  onErase?: () => void;
  /** The close writes its backup: at each read while it does, with how far the zip got. */
  onBackup: (progress: JobProgress | null) => void;
  /**
   * The close deletes old backups, its rotation after the zip: at each read
   * while it does. A watcher that shows no step leaves it out.
   */
  onRotate?: () => void;
}

/**
 * Wait for `work`, a call that ends with the vault's close: `vault_close`, or
 * `vault_import_into`, which closes the vault it filled. While it runs, poll
 * the core close: while its erase step runs call `onErase`, while its backup
 * runs call `onBackup`, and while its rotation runs call `onRotate`, at each
 * read, so a row can say so and a window can show how far the zip got. A failed read is skipped; it never fails the
 * close. A close has no time limit: Close now is its stop.
 */
export async function waitForClose<T>(
  work: Promise<T>,
  readState: () => Promise<VaultCloseState | null>,
  events: ClosePhaseEvents,
  pollMs: number = CLOSE_PHASE_POLL_MS,
): Promise<T> {
  let settled = false;
  const poll = async () => {
    while (!settled) {
      let current: VaultCloseState | null = null;
      try {
        current = await readState();
      } catch {
        current = null;
      }
      if (settled) return;
      if (current?.state === "closing") {
        if (current.phase === "erase") events.onErase?.();
        else if (current.phase === "rotate") events.onRotate?.();
        else if (current.phase === "backup") events.onBackup(current.progress);
      }
      await delayMs(pollMs);
    }
  };
  void poll();
  try {
    return await work;
  } finally {
    settled = true;
  }
}
