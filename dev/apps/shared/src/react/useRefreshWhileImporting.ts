import { useEffect } from "react";
import type { VaultRow } from "../domain/vault/types";
import { scheduleInterval } from "./schedule";

/** How often the list is read again while a row's create or import runs that no work here owns. */
export const IMPORTING_ROW_POLL_MS = 5_000;

/**
 * Read the list again while a create or an import holds a row that this
 * window does not run (`session` `creating` or `importing`, and not one of
 * `ownVaultIds`, the vaults of this window's creates and imports: work a
 * reload of the window left running in core), so the row turns ready, or
 * goes, when that work ends. Nothing runs while no such row is listed.
 */
export function useRefreshWhileImporting(
  vaults: readonly VaultRow[],
  ownVaultIds: readonly string[],
  reload: () => void,
): void {
  const waiting = vaults.some(
    (vault) =>
      (vault.session === "creating" || vault.session === "importing") &&
      !ownVaultIds.includes(vault.id),
  );
  useEffect(() => {
    if (!waiting) return;
    return scheduleInterval(reload, IMPORTING_ROW_POLL_MS);
  }, [reload, waiting]);
}
