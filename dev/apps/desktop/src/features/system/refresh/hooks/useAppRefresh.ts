import { useCallback, useRef, useState } from "react";
import type { VaultGroup, VaultListItem } from "@upriv/shared";
import { useVaultGroupService, useVaultService } from "@/platform/services";
import { useAppSettingsContext } from "@/features/system/settings";
import { useRefreshState } from "./useRefreshState";

interface UseAppRefreshOptions {
  /** Sync open vaults' unlocked folders and refresh mounted file managers before listing. */
  syncOpenVaults?: () => Promise<void>;
  /** Apply a fresh vault list snapshot into list UI state. */
  applyVaultList: (rows: VaultListItem[], fetchStartedAt: number) => void;
  /** Apply the groups read by the same refresh. */
  applyGroups: (groups: VaultGroup[]) => void;
  /** The groups did not load; the vault list still applies. */
  onGroupsError: (error: unknown) => void;
  /** A refresh that failed, once, with its first error. */
  onError?: (error: unknown) => void;
}

/**
 * Sync open vaults and file managers, then reload app settings, the vault
 * list, and the groups together. The groups load on their own, so a failure
 * there never stops the vault list. One refresh runs at a time, and the
 * spinner turns until it settles. A refresh that outlives a data folder
 * change applies nothing and reports nothing: the new folder loads on its
 * own. File-manager tabs follow `vaults`.
 */
export function useAppRefresh({
  syncOpenVaults,
  applyVaultList,
  applyGroups,
  onGroupsError,
  onError,
}: UseAppRefreshOptions) {
  const vaultService = useVaultService();
  const vaultGroupService = useVaultGroupService();
  const { reloadSettings, dataFolderEpoch } = useAppSettingsContext();
  const { isRefreshing: spinning, refresh: spin } = useRefreshState();
  const [running, setRunning] = useState(false);
  const runningRef = useRef(false);
  const epochRef = useRef(dataFolderEpoch);
  epochRef.current = dataFolderEpoch;

  const refresh = useCallback(async () => {
    if (runningRef.current) return;
    runningRef.current = true;
    setRunning(true);
    spin();
    const fetchStartedAt = Date.now();
    const epochAtStart = epochRef.current;
    try {
      if (syncOpenVaults) {
        await syncOpenVaults().catch(() => undefined);
        if (epochRef.current !== epochAtStart) return;
      }
      const groups = vaultGroupService.list().then(
        (listed) => ({ listed }),
        (error: unknown) => ({ error }),
      );
      const [, rows] = await Promise.all([reloadSettings(), vaultService.listVaults()]);
      const groupsRead = await groups;
      if (epochRef.current !== epochAtStart) return;
      applyVaultList(rows, fetchStartedAt);
      if ("listed" in groupsRead) applyGroups(groupsRead.listed);
      else onGroupsError(groupsRead.error);
    } catch (error) {
      if (epochRef.current === epochAtStart) onError?.(error);
    } finally {
      runningRef.current = false;
      setRunning(false);
    }
  }, [
    applyGroups,
    applyVaultList,
    onError,
    onGroupsError,
    reloadSettings,
    spin,
    syncOpenVaults,
    vaultGroupService,
    vaultService,
  ]);

  return { isRefreshing: running || spinning, refresh };
}
