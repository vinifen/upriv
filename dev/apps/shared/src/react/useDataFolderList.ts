import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  DATA_FOLDER_LIST,
  dataFolderFixedFolders,
  dataFolderGate,
  isEmptyListChanges,
  landedFolderShown,
  listChanges,
  listDraftBlocks,
  removeRow,
  selectionHere,
  type DataFolderChoice,
  type DataFolderChoiceGate,
  type DataFolderListView,
  type DataFolderStatus,
  type DeviceGroups,
  type DeviceId,
  type HereDevice,
  type LandsAt,
  type ListChanges,
  type Selection,
  type DataFolderConfirmAction,
} from "../domain";
import type { DataFolderService } from "../services";
import { useFolderStatuses } from "./useFolderStatuses";

/** The status key of Default, which has no row path. No absolute path or URI starts with `:`. */
const DEFAULT_KEY = ":default";

export interface UseDataFolderListOptions {
  service: DataFolderService;
  here: HereDevice | null;
  /** Load while true. Turning it off drops the draft. */
  active: boolean;
  /**
   * No data folder is in use (Setup, the Gate's screens): the folder the
   * list selects is always opened, so it is always checked.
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
  setDraft: (groups: DeviceGroups<DataFolderChoice>) => void;
  /** Back to the list as loaded. */
  reset: () => void;
  /** What this device selects in the draft. */
  selection: Selection<DataFolderChoice>;
  /** The folder Default names here, which no row may repeat: the list marks what Apply waits for. */
  fixedHere: string[];
  /**
   * The folder a row's path opens, once its check landed, for the list's
   * duplicates. A phone compares paths as picked: core refuses the rest.
   */
  landsAt: LandsAt;
  /** The status of a row's folder; `null` while its check runs. */
  rowStatus: (path: string) => DataFolderStatus | null;
  /** Default's status; `null` while its check runs. */
  defaultStatus: DataFolderStatus | null;
  /** Check every folder again. */
  retryStatuses: () => void;
  /**
   * Reload `view` and remove `rowNumber` from `draft` after another data folder
   * finishes deleting, keeping any other unsaved draft edits intact. Pass `null`
   * when Default was deleted to refresh statuses without touching rows.
   */
  syncAfterRowDeleted: (rowNumber: number | null) => void;
  /** What the selected folder still needs before the primary action. */
  gate: DataFolderChoiceGate;
  /** The primary action would open a folder other than the one in use. */
  switching: boolean;
  /** The draft differs from the list as loaded. */
  dirty: boolean;
  /** What the primary action sends. */
  changes: ListChanges<DataFolderChoice>;
  /** True while the primary action waits: a step missing, or a row to fix. */
  blocksPrimary: boolean;
}

/** The folder a selection names: Default, or a row's path. */
function selectedFolderKey(
  groups: DeviceGroups<DataFolderChoice>,
  hereId: DeviceId | null,
): string {
  const selection = selectionHere(groups, hereId, DATA_FOLDER_LIST);
  if (typeof selection !== "number") return selection;
  const row = hereId
    ? groups[hereId]?.rows.find((candidate) => candidate.number === selection)
    : undefined;
  // Edits keep the selection on a row of the group; Default otherwise.
  return row ? `row:${row.path.trim()}` : "default";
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
  const [loadRound, setLoadRound] = useState(0);
  const loadTicketRef = useRef(0);
  const activeRef = useRef(active);
  activeRef.current = active;
  const hereId = here?.id ?? null;

  useEffect(() => {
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
  // A check that could not run is a folder that cannot be used now: the
  // selection's gate holds the action and offers Retry.
  const check = useCallback(
    (key: string) =>
      service
        .status(key === DEFAULT_KEY ? null : key)
        .catch((): DataFolderStatus => ({ state: "other", content: null, details: null })),
    [service],
  );
  const { statuses, retry } = useFolderStatuses(keys, check, active && view !== null);

  const selection = selectionHere(draft, hereId, DATA_FOLDER_LIST);
  const selectedKey = selectedFolderKey(draft, hereId);
  const switching =
    view !== null &&
    view.explicit === null &&
    (opening || selectedKey !== selectedFolderKey(saved, hereId));
  const selectedStatus =
    selection === "default"
      ? (statuses.get(DEFAULT_KEY) ?? null)
      : selectedKey.startsWith("row:")
        ? (statuses.get(selectedKey.slice("row:".length)) ?? null)
        : null;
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
  const selectedRow = selectedKey.startsWith("row:") ? selectedKey.slice("row:".length) : null;
  const gate = dataFolderGate({
    switching,
    status: selectedStatus,
    folder: system
      ? landedFolderShown(system, selectedRow, defaultFolder, selectedStatus?.lands)
      : null,
    primaryAction,
  });
  const dirty = !isEmptyListChanges(changes);

  const syncAfterRowDeleted = useCallback(
    (rowNumber: number | null) => {
      if (!activeRef.current) return;
      if (rowNumber === null) {
        retry();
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
          retry();
        },
        () => {
          if (activeRef.current && loadTicketRef.current === ticket) retry();
        },
      );
    },
    [hereId, retry, service],
  );

  return {
    view,
    loadError,
    reload: useCallback(() => setLoadRound((round) => round + 1), []),
    saved,
    draft,
    setDraft,
    reset: useCallback(() => setDraft(view?.groups ?? EMPTY), [view]),
    selection,
    fixedHere,
    landsAt,
    rowStatus: (path) => statuses.get(path.trim()) ?? null,
    defaultStatus: statuses.get(DEFAULT_KEY) ?? null,
    retryStatuses: retry,
    syncAfterRowDeleted,
    gate,
    switching,
    dirty,
    changes,
    blocksPrimary: view === null || rowsBlocked || gate.blocksPrimary,
  };
}
