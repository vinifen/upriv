import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  DATA_FOLDER_LIST,
  dataFolderFixedFolders,
  dataFolderGate,
  firstHere,
  isAway,
  isEmptyListChanges,
  landedFolderShown,
  listChanges,
  listDraftBlocks,
  listHere,
  namedGroups,
  pathHere,
  removeRow,
  sessionChoice,
  type Choice,
  type DataFolderChoice,
  type DataFolderChoiceGate,
  type DataFolderListView,
  type DataFolderStatus,
  type DeviceGroup,
  type DeviceGroups,
  type HereDevice,
  type LandsAt,
  type ListChanges,
  type NameOf,
  type DataFolderPrimaryAction,
  type SessionEdit,
} from "../domain";
import type { DataFolderService } from "../services";
import type { StagedDataFolderDelete } from "./DataFolderDeleteContext";
import { folderListSession, type FolderListSession } from "./folderListSession";
import { useFolderStatuses } from "./useFolderStatuses";

/** The status key of Default, which has no row path. No absolute path or URI starts with `:`. */
const DEFAULT_KEY = ":default";

export interface UseDataFolderListOptions {
  service: DataFolderService;
  here: HereDevice | null;
  /** Load while true. Turning it off drops the draft. */
  active: boolean;
  /**
   * No data folder is in use (Setup, the Gate's screens): the first folder
   * of the list is always opened, so it is always checked.
   */
  opening: boolean;
  primaryAction: DataFolderPrimaryAction;
}

export interface DataFolderListDraft {
  /** The list as loaded; `null` until it answers. */
  view: DataFolderListView | null;
  /** Why the list could not be loaded, until a reload answers. */
  loadError: unknown;
  reload: () => void;
  saved: DeviceGroups<DataFolderChoice>;
  draft: DeviceGroups<DataFolderChoice>;
  setDraft: (groups: DeviceGroups<DataFolderChoice>) => void;
  /** The choice the primary action names as the one to open; `null` while the order says it. */
  openChoice: Choice<DataFolderChoice> | null;
  /** Back to the list as loaded. */
  reset: () => void;
  /** The choice to open: the one of this run, or the first of the draft on this device. */
  first: Choice<DataFolderChoice>;
  session: FolderListSession<DataFolderChoice>;
  /** The choice whose data folder is in use; `null` while there is none. */
  inUse: Choice<DataFolderChoice> | null;
  /** The choice whose data folder is open once the primary action ran. */
  leads: Choice<DataFolderChoice> | null;
  /** The folder Default names here, which no row may repeat: the list marks what Apply waits for. */
  fixedHere: string[];
  /**
   * The folder a row's path opens, once its check landed, for the list's
   * duplicates. A phone compares paths as picked: core refuses the rest.
   */
  landsAt: LandsAt;
  /** The status of a row's folder; `null` while its check runs. */
  rowStatus: (path: string) => DataFolderStatus | null;
  /** What a row's folder says of its name. */
  nameOf: NameOf;
  /** This device's group of the draft, each folder with the name it has. */
  shownHere: DeviceGroup<DataFolderChoice> | undefined;
  /** Default's status; `null` while its check runs. */
  defaultStatus: DataFolderStatus | null;
  /** Check a row's folder again, or every folder when it takes none. */
  checkAgain: (path?: string) => void;
  /**
   * Reload `view` and remove `rowNumber` from `draft` after another data folder
   * finishes deleting, keeping any other unsaved draft edits intact. Pass `null`
   * when Default was deleted to refresh statuses without touching rows.
   */
  syncAfterRowDeleted: (rowNumber: number | null) => void;
  /** What the first folder still needs before the primary action. */
  gate: DataFolderChoiceGate;
  /** The primary action opens the first folder, which is not the one in use. */
  switching: boolean;
  /** The draft differs from the list as loaded. */
  dirty: boolean;
  /** What the primary action sends. */
  changes: ListChanges<DataFolderChoice>;
  /** True while the primary action waits: a step missing, or a row to fix. */
  blocksPrimary: boolean;
}

/** The list's draft would open a data folder marked for deletion: Apply waits. */
export function opensStagedDelete(
  { first, switching }: Pick<DataFolderListDraft, "first" | "switching">,
  staged: readonly StagedDataFolderDelete[],
): boolean {
  return (
    switching && staged.some(({ target }) => !target.inUse && (target.row ?? "default") === first)
  );
}

const EMPTY: DeviceGroups<DataFolderChoice> = {};

/**
 * The data folder list as Setup, the Gate's screens, and the Data folder
 * window edit it: the list as loaded, the draft, each folder's status, and
 * the gate of the primary action. The disk changes only in
 * `data_folder_apply`, which takes `changes`.
 */
export function useDataFolderList({
  service,
  here,
  active,
  opening,
  primaryAction,
}: UseDataFolderListOptions): DataFolderListDraft {
  const [view, setView] = useState<DataFolderListView | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [draft, setDraft] = useState<DeviceGroups<DataFolderChoice>>(EMPTY);
  const [edit, setEdit] = useState<SessionEdit<DataFolderChoice>>();
  const [loadRound, setLoadRound] = useState(0);
  const loadTicketRef = useRef(0);
  const activeRef = useRef(active);
  activeRef.current = active;
  const hereId = here?.id ?? null;

  useEffect(() => {
    setEdit(undefined);
    const ticket = ++loadTicketRef.current;
    if (!active) {
      setView(null);
      setLoadError(null);
      setDraft(EMPTY);
      return;
    }
    let current = true;
    setLoadError(null);
    service.list().then(
      (loaded) => {
        if (!current || loadTicketRef.current !== ticket) return;
        setView(loaded);
        setDraft(loaded.groups);
      },
      (error: unknown) => {
        if (current && loadTicketRef.current === ticket) setLoadError(error);
      },
    );
    return () => {
      current = false;
    };
  }, [active, loadRound, service]);

  const saved = view?.groups ?? EMPTY;
  const savedHere = listHere(saved, hereId, DATA_FOLDER_LIST);
  const draftHere = listHere(draft, hereId, DATA_FOLDER_LIST);
  // `useFolderStatuses` follows the paths themselves, not this array.
  const keys = view ? [DEFAULT_KEY, ...draftHere.rows.map((row) => row.path)] : [];
  // A check that could not run is a folder that cannot be used now: the gate
  // holds the action and offers Check again.
  const check = useCallback(
    (key: string) =>
      service
        .status(key === DEFAULT_KEY ? null : key)
        .catch((): DataFolderStatus => ({ state: "other", content: null, details: null })),
    [service],
  );
  const { statuses, checkAgain } = useFolderStatuses(keys, check, active && view !== null);

  const inUse = view?.inUse ?? null;
  /** The list holds `choice` as saved: the same row with the same path, or Default. */
  const asSaved = (choice: Choice<DataFolderChoice>) => {
    const path = pathHere(draftHere, choice);
    return typeof choice !== "number" || (path !== null && path === pathHere(savedHere, choice));
  };
  // As core's apply decides it: the one in use stays while the change keeps
  // it in the list and leaves the first place alone.
  const keepsInUse = inUse === null || asSaved(inUse);
  const listFirst = firstHere(draft, hereId, DATA_FOLDER_LIST) ?? "default";
  const savedFirst = firstHere(saved, hereId, DATA_FOLDER_LIST) ?? "default";
  const sameFirst = listFirst === savedFirst && asSaved(listFirst);
  const held = view?.sessionOnly ? inUse : null;
  const chosen = sessionChoice(edit, held, savedHere, draftHere);
  // Core opens another first choice by itself. The one that was first already
  // opens only when it is named: the person went back to it.
  const backToFirst =
    sameFirst && edit && !edit.kept && (edit.choice === null || edit.choice === listFirst);
  const openChoice = chosen ?? (backToFirst ? listFirst : null);
  const first = openChoice ?? listFirst;
  const firstPath = pathHere(draftHere, first);
  const firstStatus = statuses.get(firstPath ?? DEFAULT_KEY) ?? null;
  const switching =
    view !== null &&
    view.explicit === null &&
    (opening || !keepsInUse || (first !== inUse && (openChoice !== null || !sameFirst)));
  const mayWait = openChoice === null && !opening && inUse !== null && keepsInUse && asSaved(first);
  const waitsForFirst = mayWait && firstStatus !== null && isAway(firstStatus.state);
  const leads = switching && !waitsForFirst ? first : inUse;
  const changes = useMemo(() => listChanges(saved, draft, DATA_FOLDER_LIST), [draft, saved]);
  const system = here?.system ?? null;
  const defaultFolder = view?.defaultFolder ?? null;
  const fixedHere = system ? dataFolderFixedFolders(system, defaultFolder) : [];
  const landsAt = useCallback<LandsAt>(
    (path) =>
      system && system !== "android"
        ? (landedFolderShown(system, path, null, statuses.get(path.trim())?.lands) ?? path)
        : path,
    [statuses, system],
  );
  const rowsBlocked = listDraftBlocks(saved, draft, DATA_FOLDER_LIST, hereId, fixedHere, landsAt);
  const gate = dataFolderGate({
    switching,
    status: firstStatus,
    folder: system
      ? (firstStatus?.foundAt ??
        landedFolderShown(system, firstPath, defaultFolder, firstStatus?.lands))
      : null,
    mayWait,
    phoneDefault: system === "android" && first === "default",
    primaryAction,
  });
  const dirty = (openChoice !== null && openChoice !== inUse) || !isEmptyListChanges(changes);
  const nameOf: NameOf = (path) => statuses.get(path.trim())?.name;

  const syncAfterRowDeleted = useCallback(
    (rowNumber: number | null) => {
      if (!activeRef.current) return;
      setEdit(undefined);
      if (rowNumber === null) {
        checkAgain();
        return;
      }
      const ticket = ++loadTicketRef.current;
      void service.list().then(
        (loaded) => {
          if (!activeRef.current || loadTicketRef.current !== ticket) return;
          setView(loaded);
          if (hereId) {
            setDraft((current) => removeRow(current, hereId, rowNumber, DATA_FOLDER_LIST));
          }
          checkAgain();
        },
        () => {
          if (activeRef.current && loadTicketRef.current === ticket) checkAgain();
        },
      );
    },
    [checkAgain, hereId, service],
  );

  return {
    view,
    loadError,
    reload: useCallback(() => setLoadRound((round) => round + 1), []),
    saved,
    draft,
    setDraft,
    openChoice,
    session: folderListSession({
      edit,
      saved: savedHere,
      draft: draftHere,
      chosen,
      // Apply can name the first choice: it opens one the launch did not.
      triedFirst: null,
      failed: false,
      used: inUse ?? savedFirst,
      leads,
      stage: setEdit,
    }),
    reset: useCallback(() => {
      setEdit(undefined);
      setDraft(view?.groups ?? EMPTY);
    }, [view]),
    first,
    inUse,
    leads,
    fixedHere,
    landsAt,
    rowStatus: (path) => statuses.get(path.trim()) ?? null,
    nameOf,
    shownHere: hereId ? namedGroups(draft, hereId, nameOf)[hereId] : undefined,
    defaultStatus: statuses.get(DEFAULT_KEY) ?? null,
    checkAgain,
    syncAfterRowDeleted,
    gate,
    switching,
    dirty,
    changes,
    blocksPrimary: view === null || rowsBlocked || gate.blocksPrimary,
  };
}
