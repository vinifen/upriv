import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  DATA_FOLDER_ERROR_CODES,
  deleteModeOverwrites,
  isDataFolderGoneError,
  isRpcError,
  type DataFolderDeleteOutcome,
  type DeleteMode,
} from "../domain";
import type { DataFolderService, JobService } from "../services";
import { useCoreJob, type CoreJob } from "./useCoreJob";

/** Identifies which data folder a delete targets and where it was started. */
export interface DataFolderDeleteTarget {
  confirmation: string;
  /** Row number in this device's data folder list, or `null` for Default. */
  row: number | null;
  /** Stored path of the row (used by the mobile SAF bridge to mount and release its tree). */
  rowPath?: string | null;
  /** True when deleting the active data folder currently in use. */
  inUse: boolean;
  /** True when started from the Gate (no data folder in use). */
  fromGate?: boolean;
}

export interface DataFolderDeleteJobMeta {
  target: DataFolderDeleteTarget;
  mode: DeleteMode;
  outsideBackups: boolean;
  /** Delete now requested from the start. */
  now: boolean;
}

export type DataFolderDeleteRunning = CoreJob<DataFolderDeleteJobMeta>;

/** Failure of an in-use data folder delete, held on the full-screen overlay until OK. */
export interface DataFolderDeleteFailure {
  target: DataFolderDeleteTarget;
  error: unknown;
}

export type DataFolderDeleteFinishedEvent =
  | { kind: "done"; target: DataFolderDeleteTarget; outcome: DataFolderDeleteOutcome }
  | { kind: "failed"; target: DataFolderDeleteTarget; error: unknown }
  | { kind: "cancelled"; target: DataFolderDeleteTarget };

export interface DataFolderDeleteContextValue {
  running: DataFolderDeleteRunning | null;
  /** Non-null when an in-use delete failed and awaits user acknowledgment on the screen. */
  failure: DataFolderDeleteFailure | null;
  /** True while OK on the failure screen is re-probing the data folder. */
  acknowledgingFailure: boolean;
  /** Delete now applies to the running delete (started, overwrites, not yet asked). */
  deleteNowOffered: boolean;
  /** Start a data folder delete. Returns false when one is already running or awaiting OK. */
  start: (
    target: DataFolderDeleteTarget,
    mode: DeleteMode,
    outsideBackups: boolean,
    now?: boolean,
  ) => boolean;
  /** Ask core to finish the running overwriting delete without further overwrites. */
  deleteNow: () => void;
  /** Re-probe after an in-use delete failure and either leave to Gate or stay. */
  acknowledgeFailure: () => Promise<void>;
  /** Subscribe to completion, failure, or cancellation events of any data folder delete. */
  subscribeFinished: (listener: (event: DataFolderDeleteFinishedEvent) => void) => () => void;
}

export interface DataFolderDeleteProviderProps {
  dataFolderService: Pick<DataFolderService, "deleteDataFolder" | "deleteProbe">;
  jobs: JobService;
  holdIntegrityReports: () => () => void;
  leaveDeletedDataFolder: (options: { reset: boolean }) => void;
  onToast: (message: string) => void;
  formatOutcomeToast: (outcome: DataFolderDeleteOutcome) => string;
  formatErrorToast: (error: unknown) => string;
  children: ReactNode;
}

const DataFolderDeleteContext = createContext<DataFolderDeleteContextValue | null>(null);

/**
 * Owns the single active `data_folder_delete` job above `DataFolderGate`, so
 * deletes started from the Gate or from the Data folder window outlive modal
 * teardown and coordinate with integrity holds, toasts, and Gate re-resolution.
 */
export function DataFolderDeleteProvider({
  dataFolderService,
  jobs,
  holdIntegrityReports,
  leaveDeletedDataFolder,
  onToast,
  formatOutcomeToast,
  formatErrorToast,
  children,
}: DataFolderDeleteProviderProps) {
  const [failure, setFailure] = useState<DataFolderDeleteFailure | null>(null);
  const [acknowledgingFailure, setAcknowledgingFailure] = useState(false);
  const [askedFor, setAskedFor] = useState<string | null>(null);
  const failureRef = useRef<DataFolderDeleteFailure | null>(null);
  const acknowledgingRef = useRef(false);
  const integrityReleaseRef = useRef<(() => void) | null>(null);
  const finishedListenersRef = useRef(new Set<(event: DataFolderDeleteFinishedEvent) => void>());

  const callbacksRef = useRef({
    holdIntegrityReports,
    leaveDeletedDataFolder,
    onToast,
    formatOutcomeToast,
    formatErrorToast,
  });
  callbacksRef.current = {
    holdIntegrityReports,
    leaveDeletedDataFolder,
    onToast,
    formatOutcomeToast,
    formatErrorToast,
  };

  const releaseIntegrityHold = useCallback(() => {
    const release = integrityReleaseRef.current;
    integrityReleaseRef.current = null;
    release?.();
  }, []);

  useEffect(() => () => releaseIntegrityHold(), [releaseIntegrityHold]);

  const emitFinished = useCallback((event: DataFolderDeleteFinishedEvent) => {
    for (const listener of [...finishedListenersRef.current]) {
      listener(event);
    }
  }, []);

  const { job, start: startJob } = useCoreJob<DataFolderDeleteJobMeta, DataFolderDeleteOutcome>(
    jobs,
    {
      onDone: (outcome, meta) => {
        setAskedFor(null);
        if (meta.target.inUse) {
          releaseIntegrityHold();
        }
        callbacksRef.current.onToast(callbacksRef.current.formatOutcomeToast(outcome));
        emitFinished({ kind: "done", target: meta.target, outcome });
        if (meta.target.inUse) {
          callbacksRef.current.leaveDeletedDataFolder({ reset: true });
        } else if (meta.target.fromGate) {
          callbacksRef.current.leaveDeletedDataFolder({ reset: false });
        }
      },
      onFailed: (error, meta) => {
        setAskedFor(null);
        emitFinished({ kind: "failed", target: meta.target, error });
        if (meta.target.inUse) {
          // Keep the integrity hold active until the user presses OK and re-probe completes.
          const next = { target: meta.target, error };
          failureRef.current = next;
          setFailure(next);
          return;
        }
        callbacksRef.current.onToast(callbacksRef.current.formatErrorToast(error));
      },
      onCancelled: (meta) => {
        setAskedFor(null);
        if (meta.target.inUse) {
          releaseIntegrityHold();
        }
        emitFinished({ kind: "cancelled", target: meta.target });
      },
      onStopRefused: () => {},
    },
  );

  const start = useCallback(
    (
      target: DataFolderDeleteTarget,
      mode: DeleteMode,
      outsideBackups: boolean,
      now = false,
    ): boolean => {
      if (failureRef.current || acknowledgingRef.current) return false;
      const meta: DataFolderDeleteJobMeta = { target, mode, outsideBackups, now };
      if (integrityReleaseRef.current) return false;
      if (target.inUse) {
        integrityReleaseRef.current = callbacksRef.current.holdIntegrityReports();
      }
      const started = startJob(meta, (jobId) =>
        dataFolderService.deleteDataFolder({
          confirmation: target.confirmation,
          row: target.row,
          rowPath: target.rowPath,
          mode,
          outsideBackups,
          now,
          job: jobId,
        }),
      );
      if (!started && target.inUse) {
        releaseIntegrityHold();
      }
      return started;
    },
    [dataFolderService, releaseIntegrityHold, startJob],
  );

  const deleteNowAsked = job !== null && (job.now || askedFor === job.id);
  const deleteNowOffered =
    job !== null && job.startedAt !== null && !deleteNowAsked && deleteModeOverwrites(job.mode);

  const deleteNow = useCallback(() => {
    if (!job || !deleteNowOffered) return;
    const id = job.id;
    setAskedFor(id);
    const retry = () => setAskedFor((asked) => (asked === id ? null : asked));
    void jobs.hurry(id).then((accepted) => {
      if (!accepted) retry();
    }, retry);
  }, [deleteNowOffered, job, jobs]);

  const acknowledgeFailure = useCallback(async () => {
    const current = failureRef.current;
    if (!current || acknowledgingRef.current) return;
    acknowledgingRef.current = true;
    setAcknowledgingFailure(true);
    let marked = false;
    try {
      const probe = await dataFolderService.deleteProbe(current.target.row, current.target.rowPath);
      marked = probe.recorded !== null;
    } catch (probeError: unknown) {
      marked =
        isDataFolderGoneError(probeError) ||
        (isRpcError(current.error) &&
          current.error.code === DATA_FOLDER_ERROR_CODES.DELETE_INCOMPLETE);
    } finally {
      releaseIntegrityHold();
      failureRef.current = null;
      setFailure(null);
      acknowledgingRef.current = false;
      setAcknowledgingFailure(false);
    }
    if (marked) {
      callbacksRef.current.leaveDeletedDataFolder({ reset: true });
    }
  }, [dataFolderService, releaseIntegrityHold]);

  const subscribeFinished = useCallback(
    (listener: (event: DataFolderDeleteFinishedEvent) => void) => {
      finishedListenersRef.current.add(listener);
      return () => {
        finishedListenersRef.current.delete(listener);
      };
    },
    [],
  );

  const value = useMemo<DataFolderDeleteContextValue>(
    () => ({
      running: job,
      failure,
      acknowledgingFailure,
      deleteNowOffered,
      start,
      deleteNow,
      acknowledgeFailure,
      subscribeFinished,
    }),
    [
      acknowledgeFailure,
      acknowledgingFailure,
      deleteNow,
      deleteNowOffered,
      failure,
      job,
      start,
      subscribeFinished,
    ],
  );

  return (
    <DataFolderDeleteContext.Provider value={value}>{children}</DataFolderDeleteContext.Provider>
  );
}

export function useDataFolderDelete(): DataFolderDeleteContextValue {
  const ctx = useContext(DataFolderDeleteContext);
  if (!ctx) {
    throw new Error("useDataFolderDelete must be used within DataFolderDeleteProvider");
  }
  return ctx;
}
