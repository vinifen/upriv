import { useCallback, useEffect, useRef } from "react";
import type { EndedVault } from "../domain";
import type { VaultRow } from "../domain/vault/types";
import type { VaultService } from "../services/vault/VaultService";
import { scheduleInterval } from "./schedule";

/** How often core is asked whether an open vault lost its drive. */
export const ENDED_SESSIONS_POLL_MS = 3_000;

/**
 * Tell the screen which open vaults core ended by itself (`endedSessions`).
 * Asks every {@link ENDED_SESSIONS_POLL_MS} while a vault is open, and at once
 * when the open vaults change, so a list read again just before is told too.
 * The answer is a function that asks now, for an error that says a drive went
 * away: one asked while another waits runs right after it. Nothing runs until
 * a data folder is in use (`ready`).
 */
export function useEndedSessions(
  vaultService: Pick<VaultService, "endedSessions">,
  ready: boolean,
  vaults: readonly VaultRow[],
  events: { onEnded: (vaults: EndedVault[]) => void; onFailed: (error: unknown) => void },
): () => void {
  const eventsRef = useRef(events);
  eventsRef.current = events;
  const readyRef = useRef(ready);
  readyRef.current = ready;
  const askingRef = useRef(false);
  const againRef = useRef(false);

  const ask = useCallback(() => {
    if (!readyRef.current) return;
    if (askingRef.current) {
      againRef.current = true;
      return;
    }
    askingRef.current = true;
    void vaultService
      .endedSessions()
      .then(
        (ended) => {
          if (ended.length > 0) eventsRef.current.onEnded(ended);
        },
        (error: unknown) => {
          if (readyRef.current) eventsRef.current.onFailed(error);
        },
      )
      .finally(() => {
        askingRef.current = false;
        if (!againRef.current) return;
        againRef.current = false;
        ask();
      });
  }, [vaultService]);

  const open = vaults
    .filter((vault) => vault.session === "open" || vault.session === "closing")
    .map((vault) => vault.id)
    .sort()
    .join("/");
  useEffect(() => {
    if (!ready) return;
    ask();
    if (!open) return;
    return scheduleInterval(ask, ENDED_SESSIONS_POLL_MS);
  }, [ask, open, ready]);

  return ask;
}
