import { useCallback } from "react";
import type { KdfChangeResult, KdfCost } from "../domain";
import type { JobService, VaultSecurityService } from "../services";
import { useCoreJob, type CoreJob } from "./useCoreJob";

/** What an Unlock effort change was started for. */
export interface KdfChangeTarget {
  vaultId: string;
  /** The effort the change moves to. */
  kdf: KdfCost;
}

/** The Unlock effort change in flight. */
export type KdfChangeJob = CoreJob<KdfChangeTarget>;

/** How an Unlock effort change ended, as the list hands it to the settings window. */
export interface KdfChangeOutcome extends KdfChangeTarget {
  /** Grows with each outcome, so the same result twice still applies. */
  seq: number;
  /** What the change did; `null` when it failed or was stopped. */
  result: KdfChangeResult | null;
  /** `null` when it was made. */
  error: unknown;
  /** Stopped before the change was made: the unlock effort is as it was. */
  stopped: boolean;
}

export interface KdfChangeJobEvents {
  onChanged: (result: KdfChangeResult, target: KdfChangeTarget) => void;
  /** Includes a wrong password, which the settings window marks on its field. */
  onFailed: (error: unknown, target: KdfChangeTarget) => void;
  /** Stopped before the new header was written: the vault is as it was. */
  onCancelled: (target: KdfChangeTarget) => void;
  /** Core refused the stop: the new header is being written. */
  onStopRefused: (error: unknown, target: KdfChangeTarget) => void;
}

/**
 * The Unlock effort change of a closed vault: a new memory and passes for the
 * same password and keys, then the pass over every file's key copy. Owned by
 * the vault list so it keeps running when the settings window closes. One at
 * a time.
 */
export function useKdfChangeJob(
  security: VaultSecurityService,
  jobs: JobService,
  events: KdfChangeJobEvents,
) {
  const {
    job,
    start: startJob,
    stop,
  } = useCoreJob<KdfChangeTarget, KdfChangeResult>(jobs, {
    onDone: (result, target) => events.onChanged(result, target),
    onFailed: (error, target) => events.onFailed(error, target),
    onCancelled: (target) => events.onCancelled(target),
    onStopRefused: (error, target) => events.onStopRefused(error, target),
  });

  /** False while another change runs. */
  const changeKdf = useCallback(
    (vaultId: string, currentPassword: string, kdf: KdfCost) =>
      startJob({ vaultId, kdf }, (id) =>
        security.changeKdf(vaultId, { currentPassword, kdf, job: id }),
      ),
    [security, startJob],
  );

  return { job, changeKdf, stop };
}
