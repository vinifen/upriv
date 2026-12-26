import type { SessionPick } from "../services/folder-lists/FolderListService";
import { FolderSessionDraft } from "./useFolderSessionDraft";
import { useContext, useCallback, useEffect, useRef, useState } from "react";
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
  pendingSession: Choice<F> | null;
  sessionOnly: boolean;
  sessionFailed: boolean;
  preserveSession?: (next: DeviceGroups<F>, restored: boolean) => void;
  selectSession?: (choice: Choice<F>) => void;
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
  const draft = useContext(FolderSessionDraft);
  const own = useRowStatuses(service, list, rowsHere(groups, hereId), vaultId);
  const behind = useRowStatuses(service, list, rowsHere(app.groups, hereId), null);
  const inherited = useSessionOrder(service, list, null, app, hereId, app.policy !== NO_CHOICES);
  const current = useSessionOrder(
    service,
    list,
    vaultId,
    { groups, policy },
    hereId,
    app.policy === NO_CHOICES || vaultId !== null,
  );
  const appUse = listUse(inherited.order, rowsHere(app.groups, hereId), (path) =>
    folderWorks(behind.get(path), user),
  );
  const use = listUse(
    current.order,
    rowsHere(groups, hereId),
    (path) => folderWorks(own.get(path), user),
    appUse,
  );
  const entry = draft?.entries[list];
  const kept = current.order.find((c) => c === entry?.retained);
  const used = kept ?? found(use);
  const session = service.session;
  const editable = draft && session && (app.policy === NO_CHOICES || vaultId !== null);
  return {
    statusOf: (path) => own.get(path.trim()),
    openIn: (path) => own.get(path.trim())?.details?.openVaults ?? [],
    sessionOnly: kept !== undefined || (used !== null && used === current.preferred),
    sessionFailed: current.failed || inherited.failed,
    pendingSession: current.order.find((c) => c === entry?.pick.choice && c !== kept) ?? null,
    preserveSession: editable
      ? (next, restored) => {
          const retained = kept ?? used ?? current.order[0];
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
          if (choice === (entry?.pick.choice ?? used)) return;
          const target = choice === used ? kept : choice;
          if (target === undefined || (kept === undefined && target === current.order[0])) {
            draft.stage(list, undefined);
            return;
          }
          const path = rowsHere(groups, hereId).find((row) => row.number === target)?.path ?? null;
          const order = orderHere(groups, hereId, policy);
          draft.stage(list, { session, retained: kept, pick: { choice: target, path, order } });
        }
      : undefined,
    used,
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

function useSessionOrder<F extends string>(
  service: FolderListService,
  list: FolderStatusList,
  vault: string | null,
  { groups, policy }: ListOfDevices<F>,
  hereId: string | null,
  enabled: boolean,
) {
  const [pick, setPick] = useState<SessionPick | null>(null);
  const [failed, setFailed] = useState(false);
  const generation = useRef(0);
  const session = enabled ? service.session : undefined;
  useEffect(() => {
    const token = ++generation.current;
    setPick(null);
    setFailed(false);
    void session?.(list, vault)
      .then((value) => {
        if (token === generation.current) setPick(value);
      })
      .catch(() => {
        if (token === generation.current) setFailed(true);
      });
    return () => {
      generation.current++;
    };
  }, [list, vault, session]);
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
    failed,
  };
}
