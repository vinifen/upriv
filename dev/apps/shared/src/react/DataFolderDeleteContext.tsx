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
  newJobId,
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

/** A confirmed data folder delete staged inside a choice card until Apply / Continue runs it. */
export interface StagedDataFolderDelete {
  target: DataFolderDeleteTarget;
  mode: DeleteMode;
  outsideBackups: boolean;
  /** True when resuming an unfinished delete (`.upriv/deleting.json`). */
  unfinished: boolean;
}

export interface DataFolderDeleteJobMeta {
  target: DataFolderDeleteTarget;
  mode: DeleteMode;
  outsideBackups: boolean;
  /** Delete now requested from the start. */
  now: boolean;
}

export type DataFolderDeleteRunning = CoreJob<DataFolderDeleteJobMeta>;

/** A data folder delete waiting sequentially behind another delete in the queue. */
export interface DataFolderDeleteQueued extends DataFolderDeleteJobMeta {
  id: string;
}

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
  /** Deletes waiting sequentially behind `running` (FIFO). */
  waiting: readonly DataFolderDeleteQueued[];
  /** True while any data folder delete is running, queued, or awaiting failure OK. */
  busy: boolean;
  /** Non-null when an in-use delete failed and awaits user acknowledgment on the screen. */
  failure: DataFolderDeleteFailure | null;
  /** True while OK on the failure screen is re-probing the data folder. */
  acknowledgingFailure: boolean;
  /** Delete now applies to the running delete (started, overwrites, not yet asked). */
  deleteNowOffered: boolean;
  /**
   * Enqueue one or more staged data folder deletes to run strictly one at a
   * time. Non-in-use targets are ordered ahead of an in-use target so active
   * teardown always happens last. Returns false when nothing was accepted.
   */
  enqueue: (items: readonly StagedDataFolderDelete[]) => boolean;
  /** Cancel a delete still waiting in the queue (nothing was touched on disk). */
  cancelQueued: (id: string) => void;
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

/** Keep non-in-use deletes ahead of an in-use delete while preserving FIFO order within each group. */
function orderDeleteQueue(items: readonly DataFolderDeleteQueued[]): DataFolderDeleteQueued[] {
  const inactive: DataFolderDeleteQueued[] = [];
  const active: DataFolderDeleteQueued[] = [];
  for (const item of items) {
    if (item.target.inUse) active.push(item);
    else inactive.push(item);
  }
  return [...inactive, ...active];
}

/**
 * Owns the sequential `data_folder_delete` queue above `DataFolderGate`, so
 * deletes started from the Gate or from the Data folder window run strictly
 * one at a time, outlive modal teardown, and coordinate with integrity holds,
 * toasts, and Gate re-resolution.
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
  const [waiting, setWaitingState] = useState<readonly DataFolderDeleteQueued[]>([]);
  const [failure, setFailure] = useState<DataFolderDeleteFailure | null>(null);
  const [acknowledgingFailure, setAcknowledgingFailure] = useState(false);
  const [askedFor, setAskedFor] = useState<string | null>(null);
  const waitingRef = useRef<readonly DataFolderDeleteQueued[]>(waiting);
  const startedRef = useRef<DataFolderDeleteJobMeta | null>(null);
  const failureRef = useRef<DataFolderDeleteFailure | null>(null);
  const acknowledgingRef = useRef(false);
  const integrityReleaseRef = useRef<(() => void) | null>(null);
  const finishedListenersRef = useRef(new Set<(event: DataFolderDeleteFinishedEvent) => void>());

  const setWaiting = useCallback((next: readonly DataFolderDeleteQueued[]) => {
    waitingRef.current = next;
    setWaitingState(next);
  }, []);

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
        startedRef.current = null;
        setAskedFor(null);
        if (meta.target.inUse) {
          releaseIntegrityHold();
        }
        callbacksRef.current.onToast(callbacksRef.current.formatOutcomeToast(outcome));
        emitFinished({ kind: "done", target: meta.target, outcome });
        if (meta.target.inUse) {
          setWaiting([]);
          callbacksRef.current.leaveDeletedDataFolder({ reset: true });
        } else if (meta.target.fromGate && waitingRef.current.length === 0) {
          callbacksRef.current.leaveDeletedDataFolder({ reset: false });
        }
      },
      onFailed: (error, meta) => {
        startedRef.current = null;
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
        startedRef.current = null;
        setAskedFor(null);
        if (meta.target.inUse) {
          releaseIntegrityHold();
        }
        emitFinished({ kind: "cancelled", target: meta.target });
      },
      onStopRefused: () => {},
    },
  );

  // Start the next queued delete once no job runs and no in-use failure awaits OK.
  // `useCoreJob` reports completion before releasing `job`, so this effect
  // advances the queue cleanly on the render after `job` clears.
  useEffect(() => {
    if (job || failure || acknowledgingFailure) return;
    const next = waiting[0];
    if (!next) return;
    if (integrityReleaseRef.current) return;
    const { id, ...meta } = next;
    if (meta.target.inUse) {
      integrityReleaseRef.current = callbacksRef.current.holdIntegrityReports();
    }
    const started = startJob(meta, (jobId) =>
      dataFolderService.deleteDataFolder({
        confirmation: meta.target.confirmation,
        row: meta.target.row,
        rowPath: meta.target.rowPath,
        mode: meta.mode,
        outsideBackups: meta.outsideBackups,
        now: meta.now,
        job: jobId,
      }),
    );
    if (!started) {
      if (meta.target.inUse) releaseIntegrityHold();
      return;
    }
    startedRef.current = meta;
    setWaiting(waitingRef.current.filter((entry) => entry.id !== id));
  }, [
    acknowledgingFailure,
    dataFolderService,
    failure,
    job,
    releaseIntegrityHold,
    setWaiting,
    startJob,
    waiting,
  ]);

  const enqueue = useCallback(
    (items: readonly StagedDataFolderDelete[]): boolean => {
      if (failureRef.current || acknowledgingRef.current || items.length === 0) return false;
      const seenRows = new Set<number | null>();
      if (startedRef.current) seenRows.add(startedRef.current.target.row);
      for (const queued of waitingRef.current) seenRows.add(queued.target.row);
      const additions: DataFolderDeleteQueued[] = [];
      for (const item of items) {
        if (seenRows.has(item.target.row)) continue;
        seenRows.add(item.target.row);
        additions.push({
          id: newJobId(),
          target: item.target,
          mode: item.mode,
          outsideBackups: item.outsideBackups,
          now: false,
        });
      }
      if (additions.length === 0) return false;
      setWaiting(orderDeleteQueue([...waitingRef.current, ...additions]));
      return true;
    },
    [setWaiting],
  );

  const cancelQueued = useCallback(
    (id: string) => {
      const removed = waitingRef.current.find((entry) => entry.id === id);
      if (!removed) return;
      setWaiting(waitingRef.current.filter((entry) => entry.id !== id));
      emitFinished({ kind: "cancelled", target: removed.target });
    },
    [emitFinished, setWaiting],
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

  const busy = job !== null || waiting.length > 0 || failure !== null || acknowledgingFailure;

  const value = useMemo<DataFolderDeleteContextValue>(
    () => ({
      running: job,
      waiting,
      busy,
      failure,
      acknowledgingFailure,
      deleteNowOffered,
      enqueue,
      cancelQueued,
      deleteNow,
      acknowledgeFailure,
      subscribeFinished,
    }),
    [
      acknowledgeFailure,
      acknowledgingFailure,
      busy,
      cancelQueued,
      deleteNow,
      deleteNowOffered,
      enqueue,
      failure,
      job,
      subscribeFinished,
      waiting,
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
