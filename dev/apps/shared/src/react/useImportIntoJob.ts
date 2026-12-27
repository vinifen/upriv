import { useCallback, useRef, useState } from "react";
import {
  askCloseToHurry,
  parseImportBlocked,
  type ImportBlocked,
  type ImportIntoChoice,
  type JobProgress,
} from "../domain";
import type {
  ImportedInto,
  ImportIntoInput,
  JobService,
  VaultLifecycleService,
  VaultService,
} from "../services";
import { useCoreJob, type CoreJob, type JobFailure } from "./useCoreJob";
import type { VaultCloseBackupWork } from "./useVaultPipelineRun";

/** What an import into a closed vault was started for. */
export interface ImportIntoTarget {
  vaultId: string;
  /** The vault's name as the list shows it, for the toasts and the end window. */
  vaultName: string;
  /** The name of what was chosen, for the import's window while it runs. */
  sourceName: string;
}

/** The import into a vault in flight. */
export type ImportIntoJob = CoreJob<ImportIntoTarget>;

/** The import's close writing its backup, for the Backups window beside a close's own. */
export interface ImportIntoCloseBackup extends VaultCloseBackupWork {
  /** When its Stop was asked for; `null` until then. */
  stoppingSince: number | null;
}

export interface ImportIntoJobEvents {
  /** It ended: every file in or named, or the person's stop, with what got in kept. */
  onImported: (result: ImportedInto, target: ImportIntoTarget) => void;
  /**
   * The walk named items that cannot be imported, before any unlock: nothing
   * changed. `leaveOut` runs it again without them, with the same password,
   * and answers false when another import started meanwhile. It is `null`
   * when the chosen item itself is one of them.
   */
  onBlocked: (
    blocked: ImportBlocked,
    target: ImportIntoTarget,
    leaveOut: (() => boolean) | null,
  ) => void;
  /**
   * It failed: before the unlock (a refused password, no room), or after it,
   * with what got in sealed and the vault closed.
   */
  onFailed: (error: unknown, target: ImportIntoTarget) => void;
  /** Stopped before the vault was unlocked: nothing changed. */
  onCancelled: (target: ImportIntoTarget) => void;
  /** Core refused the stop: every file is in, and the vault closes. */
  onStopRefused: (error: unknown, target: ImportIntoTarget) => void;
}

type Run = (target: ImportIntoTarget, input: ImportIntoInput) => boolean;

/**
 * The import into a closed vault (`vault_import_into`): its walk, then its
 * unlock, the copy, and the close that seals what got in. Owned by the vault
 * list, so it keeps running when its window closes; one at a time. While its
 * close writes the backup, `closeBackup` says how far the zip got, and
 * `stopBackup` ends that zip as Close now ends a close's.
 *
 * `failure` is why the last import failed, a refused password included, until
 * another one starts or `clearFailure` drops it: its window shows it. Blocked
 * items are a question of their own, never a failure.
 */
export function useImportIntoJob(
  vaults: VaultService,
  lifecycle: VaultLifecycleService,
  jobs: JobService,
  events: ImportIntoJobEvents,
) {
  const [failure, setFailure] = useState<JobFailure<ImportIntoTarget> | null>(null);
  const [rotatingId, setRotatingId] = useState<string | null>(null);
  const [closeBackup, setCloseBackup] = useState<ImportIntoCloseBackup | null>(null);
  const closeBackupRef = useRef(closeBackup);
  const eventsRef = useRef(events);
  eventsRef.current = events;
  /** What the running import was asked, kept out of render state since it holds the password. */
  const askedRef = useRef<ImportIntoInput | null>(null);
  /** The vault whose import runs; `null` once it settled. */
  const runningRef = useRef<string | null>(null);
  const runRef = useRef<Run>(() => false);

  const commitBackup = useCallback((next: ImportIntoCloseBackup | null) => {
    closeBackupRef.current = next;
    setCloseBackup(next);
  }, []);

  /** What the import that just settled was asked; the password goes with it. */
  const takeAsked = () => {
    const asked = askedRef.current;
    askedRef.current = null;
    return asked;
  };

  const {
    job,
    start: startJob,
    stop,
  } = useCoreJob<ImportIntoTarget, ImportedInto>(jobs, {
    onDone: (result, target) => {
      takeAsked();
      eventsRef.current.onImported(result, target);
    },
    onFailed: (error, target) => {
      const asked = takeAsked();
      if (!asked) return;
      const blocked = parseImportBlocked(error);
      if (!blocked) {
        setFailure({ target, error });
        eventsRef.current.onFailed(error, target);
        return;
      }
      const again = { ...asked, leaveOut: true };
      eventsRef.current.onBlocked(
        blocked,
        target,
        blocked.whole ? null : () => runRef.current(target, again),
      );
    },
    onCancelled: (target) => {
      takeAsked();
      eventsRef.current.onCancelled(target);
    },
    onStopRefused: (error, target) => eventsRef.current.onStopRefused(error, target),
  });

  const run = useCallback<Run>(
    (target, input) => {
      const started = startJob(target, (id) => {
        runningRef.current = target.vaultId;
        const onBackup = (progress: JobProgress | null) => {
          const current = closeBackupRef.current;
          commitBackup(
            current?.vaultId === target.vaultId
              ? { ...current, progress }
              : { vaultId: target.vaultId, startedAt: Date.now(), progress, stoppingSince: null },
          );
        };
        return vaults
          .importInto(target.vaultId, input, id, {
            onBackup,
            onRotate: () => {
              commitBackup(null);
              setRotatingId(target.vaultId);
            },
          })
          .finally(() => {
            setRotatingId(null);
            runningRef.current = null;
            commitBackup(null);
          });
      });
      if (started) {
        askedRef.current = input;
        setFailure(null);
      }
      return started;
    },
    [commitBackup, startJob, vaults],
  );
  runRef.current = run;

  /** Start the import of `choice` into the vault `target` names. False while another one runs. */
  const importInto = useCallback(
    (target: ImportIntoTarget, choice: ImportIntoChoice, password: string): boolean => {
      const { source } = choice;
      return run(target, {
        password,
        source: source.path,
        ...(source.namedByPicker ? { name: source.name } : {}),
        leaveOut: false,
        backup: choice.backup,
      });
    },
    [run],
  );

  const clearFailure = useCallback(() => setFailure(null), []);

  /** End the zip the import's close writes, as Close now ends a close's: no zip is left, and the close ends. */
  const stopBackup = useCallback(() => {
    const current = closeBackupRef.current;
    if (!current || current.stoppingSince !== null) return;
    commitBackup({ ...current, stoppingSince: Date.now() });
    void askCloseToHurry(
      () => lifecycle.hurryClose(current.vaultId, true),
      () => closeBackupRef.current?.vaultId === current.vaultId,
    );
  }, [commitBackup, lifecycle]);

  return {
    job,
    failure,
    clearFailure,
    rotatingId,
    closeBackup,
    importInto,
    stop,
    stopBackup,
  };
}
