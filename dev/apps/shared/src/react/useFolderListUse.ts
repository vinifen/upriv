import type { SessionPick } from "../services/folder-lists/FolderListService";
import { FolderSessionDraft } from "./useFolderSessionDraft";
import { useContext, useCallback, useEffect, useState } from "react";
import {
  folderWorks,
  listUse,
  namedGroups,
  orderHere,
  type Choice,
  type DeviceGroups,
  type FolderListPolicy,
  type FolderRow,
  type FolderState,
  type FolderStatus,
  type FolderUser,
  type HereDevice,
  type NameOf,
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
  /** The list as loaded: only a saved folder is in use. */
  saved: DeviceGroups<F>;
  here: HereDevice | null;
  /** The vault of a vault's list; `null` for the app's, and for a vault being created. */
  vaultId: string | null;
  /** Who uses the folders of an unlocked folder list. */
  user?: FolderUser;
  /** The app's list, which a vault's As App settings follows. */
  app?: ListOfDevices<A>;
}

export interface FolderListUse<F extends string, A extends string> {
  /** A row's status; `null` while its check runs, and nothing when it could not run. */
  statusOf: (path: string) => FolderStatus | null | undefined;
  /** What a row's folder can do now; `null` while its check runs, and when it could not run. */
  rowState: (row: FolderRow) => FolderState | null;
  /** What a row's folder says of its name. */
  nameOf: NameOf;
  /** Check a row's folder again. */
  checkAgain: (path?: string) => void;
  /** The vaults open in a row's folder now: they keep that row in the list. */
  openIn: (path: string) => readonly string[];
  /**
   * The choice in use now, as saved; `null` while a check runs, while no
   * folder works, and for a vault being created.
   */
  used: Choice<F> | null;
  /** The choice the draft leads to once saved; `null` while a check runs, or no folder works. */
  leads: Choice<F> | null;
  pendingSession: Choice<F> | null;
  sessionOnly: boolean;
  sessionFailed: boolean;
  preserveSession?: (next: DeviceGroups<F>, restored: boolean) => void;
  selectSession?: (choice: Choice<F>) => void;
  /** The app's choice in use, behind As App settings. */
  appUsed: Choice<A> | null;
  /** The app's list, each folder with the name it has. */
  appGroups: DeviceGroups<A>;
}

const NO_GROUPS = {};
const NO_CHOICES: FolderListPolicy<never> = { kind: "unlocked_folder", fixed: [] };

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
  saved,
  policy,
  user = "plain",
  app = { groups: NO_GROUPS, policy: NO_CHOICES },
}: UseFolderListUseOptions<F, A>): FolderListUse<F, A> {
  const hereId = here?.id ?? null;
  const draft = useContext(FolderSessionDraft);
  /** A vault being created uses no folder yet, and has no session. */
  const exists = app.policy === NO_CHOICES || vaultId !== null;
  const savedRows = exists ? rowsHere(saved, hereId) : [];
  const { statuses: own, checkAgain } = useRowStatuses(
    service,
    list,
    [...rowsHere(groups, hereId), ...savedRows],
    vaultId,
  );
  const { statuses: behind } = useRowStatuses(service, list, rowsHere(app.groups, hereId), null);
  const appPick = useSessionPick(service, list, null, app.policy !== NO_CHOICES);
  const ownPick = useSessionPick(service, list, vaultId, exists);
  const inherited = sessionOrder(appPick.pick, app, hereId);
  const current = sessionOrder(ownPick.pick, { groups, policy }, hereId);
  const before = sessionOrder(ownPick.pick, { groups: saved, policy }, hereId);
  const appUse = listUse(inherited.order, rowsHere(app.groups, hereId), (path) =>
    folderWorks(behind.get(path), user),
  );
  const works = (path: string) => folderWorks(own.get(path), user);
  const use = listUse(current.order, rowsHere(groups, hereId), works, appUse);
  const useNow = listUse(before.order, savedRows, works, appUse);
  const entry = draft?.entries[list];
  const kept = current.order.find((c) => c === entry?.retained);
  const leads = kept ?? found(use);
  const session = service.session;
  const editable = draft && session && exists;
  return {
    statusOf: (path) => own.get(path.trim()),
    rowState: (row) => own.get(row.path.trim())?.state ?? null,
    nameOf: (path) => own.get(path.trim())?.name,
    checkAgain,
    openIn: (path) => own.get(path.trim())?.details?.openVaults ?? [],
    sessionOnly: kept !== undefined || (leads !== null && leads === current.preferred),
    sessionFailed: ownPick.failed || appPick.failed,
    pendingSession: current.order.find((c) => c === entry?.pick.choice && c !== kept) ?? null,
    preserveSession: editable
      ? (next, restored) => {
          const retained = leads ?? current.order[0];
          const choice = entry?.pick.choice ?? retained;
          if (choice === undefined || (restored && choice === retained)) {
            draft.stage(list, undefined);
            return;
          }
          const path = rowsHere(next, hereId).find((row) => row.number === choice)?.path ?? null;
          draft.stage(list, {
            session,
            retained: restored ? undefined : retained,
            pick: { choice, path, order: orderHere(next, hereId, policy) },
          });
        }
      : undefined,
    selectSession: editable
      ? (choice) => {
          if (choice === (entry?.pick.choice ?? leads)) return;
          const target = choice === leads ? kept : choice;
          if (target === undefined || (kept === undefined && target === current.order[0])) {
            draft.stage(list, undefined);
            return;
          }
          const path = rowsHere(groups, hereId).find((row) => row.number === target)?.path ?? null;
          const order = orderHere(groups, hereId, policy);
          draft.stage(list, { session, retained: kept, pick: { choice: target, path, order } });
        }
      : undefined,
    used: exists ? found(useNow) : null,
    leads,
    appUsed: found(appUse),
    appGroups: namedGroups(app.groups, hereId, (path) => behind.get(path.trim())?.name),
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
  );
}

/** The folder picked for this session in one list, as core keeps it. */
function useSessionPick(
  service: FolderListService,
  list: FolderStatusList,
  vault: string | null,
  enabled: boolean,
) {
  const [pick, setPick] = useState<SessionPick | null>(null);
  const [failed, setFailed] = useState(false);
  const session = enabled ? service.session : undefined;
  useEffect(() => {
    let current = true;
    setPick(null);
    setFailed(false);
    void session?.(list, vault)
      .then((value) => {
        if (current) setPick(value);
      })
      .catch(() => {
        if (current) setFailed(true);
      });
    return () => {
      current = false;
    };
  }, [list, vault, session]);
  return { pick, failed };
}

/** The order this session follows: the picked choice first, while the list is as it was picked in. */
function sessionOrder<F extends string>(
  pick: SessionPick | null,
  { groups, policy }: ListOfDevices<F>,
  hereId: string | null,
) {
  const order = orderHere(groups, hereId, policy);
  const path = (choice: string | number) =>
    rowsHere(groups, hereId).find((row) => row.number === choice)?.path ?? null;
  const preferred =
    pick &&
    pick.order.length === order.length &&
    order.every((c, i) => c === pick.order[i]) &&
    pick.path === path(pick.choice)
      ? order.find((c) => c === pick.choice)
      : undefined;
  return {
    preferred,
    order: preferred === undefined ? order : [preferred, ...order.filter((c) => c !== preferred)],
  };
}
