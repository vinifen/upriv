import { useCallback, useEffect, useRef, useState } from "react";
import { normalizeVaultSettings, type VaultSettings } from "../domain";
import { peekVaultSettings, type VaultService } from "../services";
import { useOperationLimit } from "./useOperationLimit";

interface Held {
  vaultId: string;
  /** `null` while they load. */
  settings: VaultSettings | null;
}

/**
 * The settings of the vault a window shows, `null` while it is closed: the ones
 * this run already read at once, then the ones on the disk.
 */
export function useVaultSettingsRead(service: VaultService, vaultId: string | null) {
  const [held, setHeld] = useState<Held | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [attempt, setAttempt] = useState(0);
  /** The read whose answer still counts. */
  const current = useRef(0);

  if ((held?.vaultId ?? null) !== vaultId) {
    const known = vaultId === null ? undefined : peekVaultSettings(vaultId);
    setHeld(
      vaultId === null ? null : { vaultId, settings: known ? normalizeVaultSettings(known) : null },
    );
    setError(null);
  }

  useEffect(() => {
    if (vaultId === null) return;
    const read = ++current.current;
    setError(null);
    service.getSettings(vaultId).then(
      (settings) => {
        if (read !== current.current) return;
        if (settings) setHeld({ vaultId, settings: normalizeVaultSettings(settings) });
        else setError(new Error("missing settings"));
      },
      (reason: unknown) => {
        if (read === current.current) setError(reason);
      },
    );
    return () => {
      current.current += 1;
    };
  }, [attempt, service, vaultId]);

  const settings = held?.vaultId === vaultId ? held.settings : null;
  const limit = useOperationLimit(vaultId !== null && !settings && error === null, attempt);
  useEffect(() => {
    if (limit.timedOut) current.current += 1;
  }, [limit.timedOut]);

  /** A save left these on the disk, and a rename may have changed the vault's id. */
  const replace = useCallback((vaultId: string, settings: VaultSettings) => {
    current.current += 1;
    setHeld({ vaultId, settings });
  }, []);
  const retry = useCallback(() => setAttempt((count) => count + 1), []);

  return {
    settings,
    /** Why there are none to show. */
    error: settings ? null : error,
    timedOut: limit.timedOut,
    retry,
    replace,
  };
}

/** A settings window's load, for what it shows while it has none. */
export type VaultSettingsLoad = Pick<
  ReturnType<typeof useVaultSettingsRead>,
  "error" | "timedOut" | "retry"
>;
