import { useCallback } from "react";
import {
  folderWorks,
  listUse,
  orderHere,
  type Choice,
  type DeviceGroups,
  type FolderListPolicy,
  type FolderStatus,
  type FolderUser,
  type HereDevice,
  type UsedChoice,
} from "../domain";
import type { FolderListService, FolderStatusList } from "../services";
import { useFolderStatuses } from "./useFolderStatuses";

interface ListOfDevices<F extends string> {
  groups: DeviceGroups<F>;
  policy: FolderListPolicy<F>;
}

export interface UseFolderListUseOptions<
  F extends string,
  A extends string,
> extends ListOfDevices<F> {
  service: FolderListService;
  list: FolderStatusList;
  here: HereDevice | null;
  /** The vault of a vault's list; `null` for the app's, and for a vault being created. */
  vaultId: string | null;
  /** Who uses the folders of an unlocked folder list. */
  user?: FolderUser;
  /** The app's list, which a vault's As System settings follows. */
  app?: ListOfDevices<A>;
}

export interface FolderListUse<F extends string, A extends string> {
  /** A row's status; `null` while its check runs, and nothing when it could not run. */
  statusOf: (path: string) => FolderStatus | null | undefined;
  /** The vaults open in a row's folder now: they keep that row in the list. */
  openIn: (path: string) => readonly string[];
  /** The choice in use now; `null` while a check runs, or no folder works. */
  used: Choice<F> | null;
  /** The app's choice in use, behind As System settings. */
  appUsed: Choice<A> | null;
}

const NO_GROUPS = {};
const NO_CHOICES: FolderListPolicy<never> = { kind: "unlocked", fixed: [] };

/**
 * An unlocked folder or backup list as this device sees it now: the status
 * of each row, checked on its own, and the choice they lead to.
 */
export function useFolderListUse<F extends string, A extends string = never>({
  service,
  list,
  here,
  vaultId,
  groups,
  policy,
  user = "plain",
  app = { groups: NO_GROUPS, policy: NO_CHOICES },
}: UseFolderListUseOptions<F, A>): FolderListUse<F, A> {
  const hereId = here?.id ?? null;
  const own = useRowStatuses(service, list, rowsHere(groups, hereId), vaultId);
  const behind = useRowStatuses(service, list, rowsHere(app.groups, hereId), null);
  const appUse = listUse(
    orderHere(app.groups, hereId, app.policy),
    rowsHere(app.groups, hereId),
    (path) => folderWorks(behind.get(path), user),
  );
  const use = listUse(
    orderHere(groups, hereId, policy),
    rowsHere(groups, hereId),
    (path) => folderWorks(own.get(path), user),
    appUse,
  );
  return {
    statusOf: (path) => own.get(path.trim()),
    openIn: (path) => own.get(path.trim())?.details?.openVaults ?? [],
    used: found(use),
    appUsed: found(appUse),
  };
}

function found<F extends string>(use: UsedChoice<F>): Choice<F> | null {
  return use.state === "found" ? use.choice : null;
}

function rowsHere<F extends string>(groups: DeviceGroups<F>, hereId: string | null) {
  return (hereId ? groups[hereId]?.rows : undefined) ?? [];
}

function useRowStatuses(
  service: FolderListService,
  list: FolderStatusList,
  rows: readonly { path: string }[],
  vaultId: string | null,
) {
  const check = useCallback(
    (path: string) => service.status(list, path, vaultId),
    [service, list, vaultId],
  );
  return useFolderStatuses(
    rows.map((row) => row.path),
    check,
  ).statuses;
}
