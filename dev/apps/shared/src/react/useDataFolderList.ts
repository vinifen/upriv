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
  namedGroups,
  removeRow,
  type Choice,
  type DataFolderChoice,
  type DataFolderChoiceGate,
  type DataFolderListView,
  type DataFolderStatus,
  type DeviceGroup,
  type DeviceGroups,
  type DeviceId,
  type HereDevice,
  type LandsAt,
  type ListChanges,
  type NameOf,
  type DataFolderConfirmAction,
} from "../domain";
import type { DataFolderService } from "../services";
import type { StagedDataFolderDelete } from "./DataFolderDeleteContext";
import type { NeutralEdit } from "./useFolderListEditor";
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
  primaryAction: DataFolderConfirmAction;
}

export interface DataFolderListDraft {
  /** The list as loaded; `null` until it answers. */
  view: DataFolderListView | null;
  /** Why the list could not be loaded, until a reload answers. */
  loadError: unknown;
  reload: () => void;
  saved: DeviceGroups<DataFolderChoice>;
  draft: DeviceGroups<DataFolderChoice>;
  /** `edit` names an edit that keeps the data folder in use, or the one picked for this session. */
  setDraft: (groups: DeviceGroups<DataFolderChoice>, edit?: NeutralEdit) => void;
  openChoice: Choice<DataFolderChoice> | null;
  sessionOnly: boolean;
  /** Back to the list as loaded. */
  reset: () => void;
  /** The first choice of the draft on this device: what a launch opens while it answers. */
  first: Choice<DataFolderChoice>;
  pending: Choice<DataFolderChoice> | null;
  selectSession: (choice: Choice<DataFolderChoice>) => void;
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

/** The path of the row `choice` names on this device; `null` for Default and a row not there. */
function rowPathOf(
  groups: DeviceGroups<DataFolderChoice>,
  hereId: DeviceId | null,
  choice: Choice<DataFolderChoice>,
): string | null {
  const rows = hereId ? groups[hereId]?.rows : undefined;
  return rows?.find((row) => row.number === choice)?.path.trim() ?? null;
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
  const [moveOnly, setMoveOnly] = useState(false);
  const [picked, setPicked] = useState<Choice<DataFolderChoice> | null>(null);
  const [loadRound, setLoadRound] = useState(0);
  const loadTicketRef = useRef(0);
  const activeRef = useRef(active);
  activeRef.current = active;
  const hereId = here?.id ?? null;

  useEffect(() => {
    setMoveOnly(false);
    setPicked(null);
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
  const rows = (hereId ? draft[hereId]?.rows : undefined) ?? [];
  // `useFolderStatuses` follows the paths themselves, not this array.
  const keys = view ? [DEFAULT_KEY, ...rows.map((row) => row.path)] : [];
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
    const path = rowPathOf(draft, hereId, choice);
    return (
      typeof choice !== "number" || (path !== null && path === rowPathOf(saved, hereId, choice))
    );
  };
  // As core's apply decides it: the one in use stays while the change keeps
  // it in the list and leaves the first place alone.
  const keepsInUse = inUse === null || asSaved(inUse);
  const listFirst = firstHere(draft, hereId, DATA_FOLDER_LIST) ?? "default";
  const sameFirst = listFirst === firstHere(saved, hereId, DATA_FOLDER_LIST) && asSaved(listFirst);
  const keepCurrent = moveOnly && !opening && keepsInUse && !sameFirst && inUse !== null;
  const listSwitches =
    opening || !keepsInUse || (!keepCurrent && !sameFirst && listFirst !== inUse);
  // Picking the one in use says something only where the list leaves it.
  const pending = picked === inUse && !listSwitches ? null : picked;
  const first = pending ?? listFirst;
  const firstPath = rowPathOf(draft, hereId, first);
  const firstStatus = statuses.get(firstPath ?? DEFAULT_KEY) ?? null;
  const switching =
    view !== null &&
    view.explicit === null &&
    (opening || (pending === null ? listSwitches : pending !== inUse || !keepsInUse));
  const mayWait = pending === null && !opening && inUse !== null && keepsInUse && asSaved(first);
  const waitsForFirst = mayWait && firstStatus !== null && isAway(firstStatus.state);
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
  const dirty = pending !== null || !isEmptyListChanges(changes);
  const nameOf: NameOf = (path) => statuses.get(path.trim())?.name;

  const syncAfterRowDeleted = useCallback(
    (rowNumber: number | null) => {
      if (!activeRef.current) return;
      setMoveOnly(false);
      setPicked(null);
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
    setDraft: (groups, edit) => {
      if (edit !== "name") setMoveOnly(edit === "order");
      if (edit === undefined) setPicked(null);
      setDraft(groups);
    },
    pending,
    sessionOnly: keepCurrent || view?.sessionOnly === true,
    openChoice: pending ?? (keepCurrent ? inUse : null),
    selectSession: setPicked,
    reset: useCallback(() => {
      setMoveOnly(false);
      setPicked(null);
      setDraft(view?.groups ?? EMPTY);
    }, [view]),
    first,
    inUse,
    leads: switching && !waitsForFirst ? first : inUse,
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
