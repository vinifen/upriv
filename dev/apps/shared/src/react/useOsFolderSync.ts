import { useEffect, useRef } from "react";
import { isRpcError, VAULT_ERROR_CODES } from "../domain";
import { scheduleInterval } from "./schedule";

/** How often an open vault with an unlocked folder checks its core tree revision. */
export const OS_FOLDER_SYNC_POLL_MS = 2_000;

export interface UseOsFolderSyncOptions {
  /** Active only while the vault has an unlocked folder, its file manager is shown, and no app import runs. */
  enabled: boolean;
  /** Periodic revision polling. Pass `false` when another hook already polls the same revision. */
  poll?: boolean;
  /** Lightweight revision check (`vault_fs_tree_revision`). Must be cheap when nothing changed. */
  sync: () => Promise<void>;
  /** Whether the host window/app is visible. Hidden windows skip polling ticks. */
  isVisible?: () => boolean;
  /** Subscribe to focus / foreground transitions to trigger an immediate check. */
  subscribeForeground?: (onForeground: () => void) => () => void;
  /** Polling interval in milliseconds. Defaults to {@link OS_FOLDER_SYNC_POLL_MS}. */
  intervalMs?: number;
}

/**
 * Keeps the in-app file manager aligned with changes made through the OS
 * unlocked folder by polling `vault_fs_tree_revision` (a single RAM integer in
 * core) while visible and checking immediately when the window regains focus.
 *
 * Skips overlapping checks, pauses while hidden, and stops cleanly when core
 * reports `VAULT_NOT_OPEN`.
 */
export function useOsFolderSync({
  enabled,
  poll = true,
  sync,
  isVisible,
  subscribeForeground,
  intervalMs = OS_FOLDER_SYNC_POLL_MS,
}: UseOsFolderSyncOptions): void {
  const syncRef = useRef(sync);
  syncRef.current = sync;
  const isVisibleRef = useRef(isVisible);
  isVisibleRef.current = isVisible;
  const subscribeRef = useRef(subscribeForeground);
  subscribeRef.current = subscribeForeground;

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    let inFlight = false;
    let stopPoll = () => {};

    const run = () => {
      if (!active || inFlight) return;
      if (isVisibleRef.current && !isVisibleRef.current()) return;
      inFlight = true;
      void syncRef.current().then(
        () => {
          inFlight = false;
        },
        (error: unknown) => {
          inFlight = false;
          if (isRpcError(error) && error.code === VAULT_ERROR_CODES.VAULT_NOT_OPEN) {
            stopPoll();
          }
        },
      );
    };

    const unsubscribe = subscribeRef.current ? subscribeRef.current(run) : () => {};
    if (poll) {
      stopPoll = scheduleInterval(run, intervalMs);
    }

    return () => {
      active = false;
      unsubscribe();
      stopPoll();
    };
  }, [enabled, intervalMs, poll]);
}
