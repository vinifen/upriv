import { useCallback, useEffect, useRef, useState } from "react";
import {
  VAULT_ERROR_CODES,
  isRpcError,
  isVaultSessionGone,
  resolveVaultDisplayStatus,
  storageModeIsPlaintext,
  type PlainFolderStatus,
} from "../domain";
import type { VaultRow } from "../domain/vault/types";
import { scheduleInterval } from "./schedule";

/** How often the folder of an open plain-text vault is asked what it needs. */
export const PLAIN_FOLDER_POLL_MS = 20_000;

export interface PlainFolderWatchOptions {
  /** `vault_plain_status`. */
  status: (vaultId: string) => Promise<PlainFolderStatus>;
  /** `vault_plain_held_answer`. */
  answer: (vaultId: string, apply: boolean) => Promise<void>;
  /** The vault's folder was away or was replaced. Told once for each unlock. */
  onMissing: (vaultName: string) => void;
  /** The answer cannot reach the folder any more: the question is gone. */
  onUnanswerable: (error: unknown) => void;
}

/** What the window asks: files other apps, or a drive, took from an open vault's folder. */
export interface PlainHeldQuestion extends Pick<PlainFolderStatus, "removed" | "shrunk"> {
  vaultId: string;
  vaultName: string;
  submitting: boolean;
  /** Why the last answer did not work; the question stays. */
  error: unknown;
}

export interface PlainFolderWatch {
  question: PlainHeldQuestion | null;
  /** The vault loses those files too. */
  apply: () => void;
  /** The vault's files go back into the folder. */
  restore: () => void;
  /**
   * The window's own close: puts the files back, which loses nothing. After an
   * answer that did not work it only leaves, and the next check asks again.
   */
  close: () => void;
}

interface Waiting {
  vaultId: string;
  held: Pick<PlainFolderStatus, "removed" | "shrunk">;
}

/**
 * Watches the folders of the open plain-text vaults: asks about the files
 * core holds for the person, one vault at a time in the order they came up,
 * and tells once when a folder went away or was replaced.
 */
export function usePlainFolderWatch(
  vaults: readonly VaultRow[],
  options: PlainFolderWatchOptions,
): PlainFolderWatch {
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const vaultsRef = useRef(vaults);
  vaultsRef.current = vaults;
  const [waiting, setWaiting] = useState<readonly Waiting[]>([]);
  const [submittingId, setSubmittingId] = useState<string | null>(null);
  const [failure, setFailure] = useState<{ vaultId: string; error: unknown } | null>(null);
  const submittingRef = useRef(false);
  const askingRef = useRef(new Set<string>());
  const toldRef = useRef(new Set<string>());
  /** Goes up with each answer: a check asked before one says nothing after it. */
  const answersRef = useRef(0);

  const settle = useCallback((vaultId: string, held: Waiting["held"] | null) => {
    setWaiting((all) => {
      const at = all.findIndex((one) => one.vaultId === vaultId);
      if (!held) return at < 0 ? all : all.filter((one) => one.vaultId !== vaultId);
      if (at < 0) return [...all, { vaultId, held }];
      return all.map((one, index) => (index === at ? { vaultId, held } : one));
    });
  }, []);

  const ask = useCallback(
    (vaultId: string) => {
      if (askingRef.current.has(vaultId) || submittingRef.current) return;
      askingRef.current.add(vaultId);
      const answers = answersRef.current;
      optionsRef.current
        .status(vaultId)
        .then(
          (status) => {
            const vault = openPlainVaults(vaultsRef.current).find((one) => one.id === vaultId);
            if (!vault || answers !== answersRef.current) return;
            if (status.missing) {
              settle(vaultId, null);
              if (toldRef.current.has(vaultId)) return;
              toldRef.current.add(vaultId);
              optionsRef.current.onMissing(vault.displayName);
              return;
            }
            const { removed, shrunk } = status;
            settle(vaultId, removed.count + shrunk.count > 0 ? { removed, shrunk } : null);
          },
          // The next check asks again; a session that ended is told on its own.
          () => undefined,
        )
        .finally(() => askingRef.current.delete(vaultId));
    },
    [settle],
  );

  const open = openPlainVaults(vaults)
    .map((vault) => vault.id)
    .sort()
    .join("/");
  useEffect(() => {
    const ids = new Set(open ? open.split("/") : []);
    for (const id of toldRef.current) if (!ids.has(id)) toldRef.current.delete(id);
    setWaiting((all) =>
      all.every((one) => ids.has(one.vaultId)) ? all : all.filter((one) => ids.has(one.vaultId)),
    );
    if (ids.size === 0) return;
    return scheduleInterval(() => ids.forEach(ask), PLAIN_FOLDER_POLL_MS);
  }, [ask, open]);

  const first = waiting[0] ?? null;
  const vault = first ? vaults.find((one) => one.id === first.vaultId) : undefined;
  const vaultId = first && vault ? first.vaultId : null;

  const send = useCallback(
    (apply: boolean) => {
      if (!vaultId || submittingRef.current) return;
      submittingRef.current = true;
      setSubmittingId(vaultId);
      setFailure(null);
      void optionsRef.current
        .answer(vaultId, apply)
        .then(
          () => settle(vaultId, null),
          (error: unknown) => {
            if (isUnanswerable(error)) {
              settle(vaultId, null);
              optionsRef.current.onUnanswerable(error);
            } else {
              setFailure({ vaultId, error });
            }
          },
        )
        .finally(() => {
          answersRef.current += 1;
          submittingRef.current = false;
          setSubmittingId(null);
        });
    },
    [settle, vaultId],
  );

  const error = failure !== null && failure.vaultId === vaultId ? failure.error : null;
  const apply = useCallback(() => send(true), [send]);
  const restore = useCallback(() => send(false), [send]);
  const close = useCallback(() => {
    if (error === null) {
      send(false);
    } else if (vaultId) {
      setFailure(null);
      settle(vaultId, null);
    }
  }, [error, send, settle, vaultId]);

  return {
    question:
      first && vault
        ? {
            vaultId: first.vaultId,
            vaultName: vault.displayName,
            ...first.held,
            submitting: submittingId === first.vaultId,
            error,
          }
        : null,
    apply,
    restore,
    close,
  };
}

function openPlainVaults(vaults: readonly VaultRow[]): VaultRow[] {
  return vaults.filter(
    (vault) =>
      storageModeIsPlaintext(vault.storageMode) && resolveVaultDisplayStatus(vault) === "open",
  );
}

function isUnanswerable(error: unknown): boolean {
  return (
    isVaultSessionGone(error) ||
    (isRpcError(error) && error.code === VAULT_ERROR_CODES.PLAIN_FOLDER_LOST)
  );
}
