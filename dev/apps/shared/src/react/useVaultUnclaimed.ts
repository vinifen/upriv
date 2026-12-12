import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  isJobStopped,
  unclaimedSummary,
  type UnclaimedItem,
  type UnclaimedSummary,
} from "../domain";
import type { VaultFileSystemService } from "../services";
import type { FileDeleteRun } from "./useFileDeleteJobs";

export interface VaultUnclaimed {
  /** What the vault found unclaimed; null when nothing is. */
  summary: UnclaimedSummary | null;
  /** The review window is open. It closes by itself once nothing is unclaimed. */
  open: boolean;
  /** Open or close the review window. Opening it reads the list again. */
  show: (open: boolean) => void;
  /** Names a put back or a delete is working on. */
  working: ReadonlySet<string>;
  /**
   * Put these files back. Resolves to where they are now; null once a failure
   * was reported, or when every one is already being put back or deleted.
   */
  putBack: (names: string[]) => Promise<string[] | null>;
  /**
   * Delete these items for good. False once a failure was reported, when a
   * Stop came before core started it, or when every one is already being put
   * back or deleted.
   */
  remove: (names: string[]) => Promise<boolean>;
}

interface UnclaimedReport {
  /** The tree changed to `revision`, so the tree refetches. */
  mutated: (revision: number) => void;
  /** Ask core for the tree revision after a call that failed part way. */
  synced: () => Promise<void>;
  failed: (error: unknown) => void;
  /** A delete's Stop ended its overwrite: what it had not reached waits for the next normal close. */
  stopped: () => void;
}

/**
 * Data one open vault found unclaimed because no file of its tree names it.
 * Only the unlock that opened the session moves data to `unclaimed/`, and
 * only a put back or a delete takes it away, so the list is read when the
 * vault opens, when the review window opens, and after each of those calls;
 * not on every tree change. A put back has the RPC limit; a delete is one of
 * the file manager's delete jobs (`runDelete`), which runs until it ends or
 * is stopped, so `working` always clears. A list that fails to load keeps
 * what it showed: the rest of the file manager does not depend on it.
 */
export function useVaultUnclaimed(
  fs: Pick<VaultFileSystemService, "getUnclaimed" | "putBackUnclaimed" | "deleteUnclaimed">,
  vaultId: string,
  report: UnclaimedReport,
  runDelete: FileDeleteRun,
): VaultUnclaimed {
  const [loaded, setLoaded] = useState<{ vaultId: string; items: UnclaimedItem[] } | null>(null);
  const [reads, setReads] = useState(0);
  const [open, setOpen] = useState(false);
  const [working, setWorking] = useState<ReadonlySet<string>>(() => new Set());
  const { mutated, synced, failed, stopped } = report;

  useEffect(() => {
    let cancelled = false;
    fs.getUnclaimed(vaultId).then(
      (items) => {
        if (!cancelled) setLoaded({ vaultId, items });
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [fs, vaultId, reads]);

  const summary = useMemo(
    () => (loaded?.vaultId === vaultId ? unclaimedSummary(loaded.items) : null),
    [loaded, vaultId],
  );

  useEffect(() => {
    if (!summary) setOpen(false);
  }, [summary]);

  const show = useCallback((next: boolean) => {
    setOpen(next);
    if (next) setReads((count) => count + 1);
  }, []);

  /** Names in flight now, so a second press before the answer asks for nothing twice. */
  const busyRef = useRef(new Set<string>());
  const run = useCallback(
    async <T>(names: string[], call: (names: string[]) => Promise<T & { revision: number }>) => {
      const fresh = names.filter((name) => !busyRef.current.has(name));
      if (fresh.length === 0) return null;
      for (const name of fresh) busyRef.current.add(name);
      setWorking((prev) => new Set([...prev, ...fresh]));
      try {
        const done = await call(fresh);
        mutated(done.revision);
        return done;
      } catch (error) {
        // A Stop before core started the delete left everything as it was.
        if (!isJobStopped(error)) failed(error);
        await synced().catch(() => undefined);
        return null;
      } finally {
        for (const name of fresh) busyRef.current.delete(name);
        setWorking((prev) => new Set([...prev].filter((name) => !fresh.includes(name))));
        setReads((count) => count + 1);
      }
    },
    [failed, mutated, synced],
  );

  const putBack = useCallback(
    async (names: string[]) =>
      (await run(names, (fresh) => fs.putBackUnclaimed(vaultId, fresh)))?.paths ?? null,
    [fs, run, vaultId],
  );

  const remove = useCallback(
    async (names: string[]) => {
      const done = await run(names, (fresh) =>
        runDelete((job) => fs.deleteUnclaimed(vaultId, fresh, job)),
      );
      if (done?.stopped) stopped();
      return done !== null;
    },
    [fs, run, runDelete, stopped, vaultId],
  );

  return { summary, open: open && summary !== null, show, working, putBack, remove };
}
