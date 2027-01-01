import { useCallback, useContext } from "react";
import {
  folderWorks,
  heldChoice,
  listHere,
  listUse,
  namedGroups,
  sessionOrder,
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
import { folderListSession, type FolderListSession } from "./folderListSession";
import { FolderSessionDraft, useSessionPick } from "./useFolderSessionDraft";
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
  /** The choice of this run; nothing outside a settings window, as for a vault being created. */
  session: FolderListSession<F> | undefined;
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
  const inWindow = useContext(FolderSessionDraft)?.[list];
  /** A vault being created uses no folder yet. */
  const exists = app.policy === NO_CHOICES || vaultId !== null;
  const draftHere = listHere(groups, hereId, policy);
  const savedHere = listHere(saved, hereId, policy);
  const appHere = listHere(app.groups, hereId, app.policy);
  const { statuses: own, checkAgain } = useRowStatuses(
    service,
    list,
    exists ? [...draftHere.rows, ...savedHere.rows] : draftHere.rows,
    vaultId,
  );
  const { statuses: behind } = useRowStatuses(service, list, appHere.rows, null);
  const appPick = useSessionPick(service, list, null, app.policy !== NO_CHOICES);
  const appUse = listUse(
    sessionOrder(appHere.order, heldChoice(appPick.pick, appHere)),
    appHere.rows,
    (path) => folderWorks(behind.get(path), user),
  );
  const works = (path: string) => folderWorks(own.get(path), user);
  const held = choiceIn(savedHere.order, inWindow?.held);
  const chosen = choiceIn(draftHere.order, inWindow?.chosen);
  const used = found(listUse(sessionOrder(savedHere.order, held), savedHere.rows, works, appUse));
  const leads = found(
    listUse(sessionOrder(draftHere.order, chosen), draftHere.rows, works, appUse),
  );
  return {
    statusOf: (path) => own.get(path.trim()),
    rowState: (row) => own.get(row.path.trim())?.state ?? null,
    nameOf: (path) => own.get(path.trim())?.name,
    checkAgain,
    openIn: (path) => own.get(path.trim())?.details?.openVaults ?? [],
    session:
      inWindow &&
      folderListSession({
        edit: inWindow.edit && {
          ...inWindow.edit,
          choice: choiceIn(draftHere.order, inWindow.edit.choice),
        },
        saved: savedHere,
        draft: draftHere,
        chosen,
        triedFirst: chosen === null ? (draftHere.order[0] ?? null) : null,
        failed: inWindow.failed || appPick.failed,
        used: used ?? held ?? savedHere.order[0] ?? null,
        leads,
        stage: inWindow.stage,
      }),
    used: exists ? used : null,
    leads,
    appUsed: found(appUse),
    appGroups: namedGroups(app.groups, hereId, (path) => behind.get(path.trim())?.name),
  };
}

function found<F extends string>(use: UsedChoice<F>): Choice<F> | null {
  return use.state === "found" ? use.choice : null;
}

/** `choice` as `order` holds it; `null` when it does not. */
function choiceIn<F extends string>(
  order: readonly Choice<F>[],
  choice: Choice<string> | null | undefined,
): Choice<F> | null {
  return order.find((other) => other === choice) ?? null;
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
