import { useEffect, useState } from "react";
import type { VaultService } from "../services";

/**
 * The Back up when it ends switch of the import window. Each time the window
 * opens it starts on when the vault's backups are on and off when they are
 * off, from its settings; `kept`, the window's own value when it opens again
 * after a refused password, needs no read. `null` until the read lands, while
 * the switch and Import wait; a read that fails leaves it on.
 */
export function useImportIntoBackup(
  vaults: VaultService,
  vaultId: string,
  kept: boolean | null,
): [boolean | null, (backup: boolean) => void] {
  const [backup, setBackup] = useState<boolean | null>(kept);
  useEffect(() => {
    if (kept !== null) return;
    let current = true;
    void vaults.getSettings(vaultId).then(
      (settings) => {
        if (current) setBackup(settings?.backup.enabled !== false);
      },
      () => {
        if (current) setBackup(true);
      },
    );
    return () => {
      current = false;
    };
  }, [kept, vaultId, vaults]);
  return [backup, setBackup];
}
