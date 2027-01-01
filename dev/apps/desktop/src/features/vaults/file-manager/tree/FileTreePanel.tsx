import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
  type Ref,
  type RefObject,
} from "react";
import { DeleteNowModal } from "@/components/DeleteNowModal";
import { Icon } from "@/components/icons";
import { Button, ElapsedTime, JobStopButton } from "@/components/ui";
import { useTranslation } from "@/i18n";
import {
  getParentPath,
  isDescendantPath,
  isImportQueueSlotPath,
  isImportWalkPlaceholderPath,
  liveFileNameError,
  fileNameErrorI18nKey,
  ensureNodeAtPath,
  fileProblemMark,
  fileProblemRows,
  findNode,
  formatBytes,
  FILE_MANAGER_LONG_PRESS_MS,
  FILE_MANAGER_LONG_PRESS_MOVE_PX,
  FILE_PROBLEM_MARK_I18N_KEYS,
  LOGICAL_FILE_NAME_MAX_BYTES,
  isTreeStatusRow,
  nodeRows,
  pathsActedOn,
  rangeBetween,
  newFileName,
  renameSelection,
  searchResultRows,
  selectableRowPaths,
  sessionPathKind,
  visibleTreeRows,
  EXPLORER_SEARCH_MATCH_LIMIT,
  type ExplorerRow,
  type FileProblemMark,
  type FolderPresence,
  type SessionPathKind,
  type VaultWorkspaceAction,
} from "@upriv/shared";
import { useElapsed, useOperationLimit, useSearchCollapsedFolders } from "@upriv/shared/react";
import { allowFileManagerDrop, beginOsFileImport } from "../lib/osFileDrop";
import type { FileManagerApi } from "../hooks/useVaultFileManager";
import { ExplorerActions, ExplorerToolButton } from "./ExplorerActions";
import { ExplorerSearch } from "./ExplorerSearch";
import { treeDropZoneEdges, type TreeDropZoneEdge } from "./treeDropZone";
import { useRowWindow } from "./useRowWindow";

interface FileTreePanelProps {
  fm: FileManagerApi;
  /** The explorer's own element: a divider drag sizes it directly. */
  paneRef?: Ref<HTMLElement>;
  splitPercent: number;
  layout: "row" | "column";
}

/**
 * What every row may do. One object for the explorer's life, so a row draws
 * again only when its own marks change, not when the file manager does.
 */
interface FileTreeRowActions {
  dispatch: (action: VaultWorkspaceAction) => void;
  toggleFolder: (path: string) => void;
  openFile: (path: string) => void;
  commitRename: (path: string, name: string, thenWrite: boolean) => void;
  movePaths: (fromPaths: readonly string[], toFolderPath: string) => void;
  requestDelete: (paths: readonly string[]) => void;
  importOsDrop: FileManagerApi["importOsDrop"];
  showError: (error: unknown) => void;
  /** The drag as it is now. Hovering one row does not draw the others. */
  drag: () => { source: string | null; target: string | null };
  /** What an action on `path` acts on: its group, or the row alone (`pathsActedOn`). */
  actedOn: (path: string) => string[];
  /**
   * A click on a row a group can hold: alone it selects the row, and the
   * caller opens or toggles it; Ctrl/⌘ toggles it into the group; Shift
   * selects the range from the anchor (Ctrl/⌘+Shift adds it). Answers
   * whether the click stays a selection only.
   */
  select: (path: string, keys: { toggle: boolean; range: boolean }) => boolean;
  /** ↑ or ↓ from `path`: focus the next row a group can hold, extending the range with Shift. */
  step: (path: string, by: 1 | -1, extend: boolean) => void;
  /** Ctrl/⌘+A: every row of the list a group can hold. */
  selectAll: (focus: string) => void;
}

interface FileTreeRowProps {
  path: string;
  name: string;
  isFolder: boolean;
  depth: number;
  isExpanded: boolean;
  /** In the group: it looks selected. */
  isSelected: boolean;
  /** The focused row of a group of 2 or more: it wears a ring. */
  isFocused: boolean;
  /** A group can hold it: a file or folder, not a placeholder or an import on its way. */
  selectable: boolean;
  isDirty: boolean;
  pathKind: SessionPathKind | null;
  isRenaming: boolean;
  /** The row takes the first name of a file just created. */
  isNewFile: boolean;
  isDragging: boolean;
  dropZone: TreeDropZoneEdge | null;
  isPending: boolean;
  isWalkPlaceholder: boolean;
  isQueueSlot: boolean;
  isProcessing: boolean;
  /** How much of this entry is in a chosen-files vault's folder. */
  folderMark: FolderPresence | null;
  /** A file that cannot be read in full, or a folder above one. */
  problemMark: FileProblemMark | null;
  actions: FileTreeRowActions;
}

const TWISTIE_COL = "0.75rem";
const ICON_COL = "0.875rem";
const ROW_GRID = `${TWISTIE_COL} ${ICON_COL} minmax(0, 1fr)`;
const DEPTH_INDENT_PX = 10;

/** Outline around the folder under a drag and its rows, one edge per row. */
const DROP_ZONE_SHADOW: Record<TreeDropZoneEdge, string> = {
  single: "inset 0 0 0 1px var(--accent)",
  first: "inset 1px 1px 0 0 var(--accent), inset -1px 0 0 0 var(--accent)",
  middle: "inset 1px 0 0 0 var(--accent), inset -1px 0 0 0 var(--accent)",
  last: "inset 1px -1px 0 0 var(--accent), inset -1px 0 0 0 var(--accent)",
};

const DROP_ZONE_ROUNDING: Record<TreeDropZoneEdge, string> = {
  single: "rounded-sm",
  first: "rounded-t-sm",
  middle: "",
  last: "rounded-b-sm",
};

const FileTreeRow = memo(function FileTreeRow({
  path,
  name,
  isFolder,
  depth,
  isExpanded,
  isSelected,
  isFocused,
  selectable,
  isDirty,
  pathKind,
  isRenaming,
  isNewFile,
  isDragging,
  dropZone,
  isPending,
  isWalkPlaceholder,
  isQueueSlot,
  isProcessing,
  folderMark,
  problemMark,
  actions,
}: FileTreeRowProps) {
  const { t } = useTranslation();
  const { dispatch } = actions;
  const isRoot = path === "/";
  const longPressRef = useRef<number | null>(null);
  const pressOriginRef = useRef<{ x: number; y: number } | null>(null);
  const [renameValue, setRenameValue] = useState(name);
  const typedName = isNewFile ? newFileName(renameValue) : renameValue;
  const renameError = isRenaming ? liveFileNameError(typedName) : null;

  useEffect(() => {
    if (isRenaming) setRenameValue(name);
  }, [isRenaming, name]);

  // A row of a group opens the group's menu; any other row is selected alone first.
  const openContextMenu = (clientX: number, clientY: number) => {
    if (actions.actedOn(path).length < 2) dispatch({ type: "select_path", path });
    dispatch({ type: "set_context_menu", menu: { x: clientX, y: clientY, path } });
  };

  const handleActivate = () => {
    if (isRenaming || isWalkPlaceholder || isQueueSlot) return;
    if (isFolder) {
      actions.toggleFolder(path);
      return;
    }
    actions.openFile(path);
  };

  const handleClick = (event: MouseEvent) => {
    if (isRenaming) return;
    if (selectable) {
      const keys = { toggle: event.ctrlKey || event.metaKey, range: event.shiftKey };
      if (actions.select(path, keys)) return;
    }
    handleActivate();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isRenaming || event.target instanceof HTMLInputElement) return;
    const mod = event.ctrlKey || event.metaKey;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      handleActivate();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      actions.step(path, event.key === "ArrowDown" ? 1 : -1, event.shiftKey);
    } else if (mod && event.key.toLowerCase() === "a") {
      event.preventDefault();
      actions.selectAll(path);
    } else if (event.key === "Escape") {
      dispatch({ type: "clear_selection" });
    } else if (event.key === "Delete" && selectable) {
      event.preventDefault();
      actions.requestDelete(actions.actedOn(path));
    }
  };

  const handleContextMenu = (event: MouseEvent) => {
    if (isPending || isQueueSlot) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    openContextMenu(event.clientX, event.clientY);
  };

  const clearLongPress = () => {
    pressOriginRef.current = null;
    if (longPressRef.current) {
      window.clearTimeout(longPressRef.current);
      longPressRef.current = null;
    }
  };

  const handlePointerDown = (event: React.PointerEvent) => {
    if (event.pointerType !== "touch" || isPending || isWalkPlaceholder || isQueueSlot) return;
    pressOriginRef.current = { x: event.clientX, y: event.clientY };
    longPressRef.current = window.setTimeout(() => {
      openContextMenu(event.clientX, event.clientY);
    }, FILE_MANAGER_LONG_PRESS_MS);
  };

  const handlePointerMove = (event: React.PointerEvent) => {
    const origin = pressOriginRef.current;
    if (!origin || !longPressRef.current) return;
    if (
      Math.abs(event.clientX - origin.x) > FILE_MANAGER_LONG_PRESS_MOVE_PX ||
      Math.abs(event.clientY - origin.y) > FILE_MANAGER_LONG_PRESS_MOVE_PX
    ) {
      clearLongPress();
    }
  };

  useEffect(() => {
    return () => {
      if (longPressRef.current) {
        window.clearTimeout(longPressRef.current);
        longPressRef.current = null;
      }
    };
  }, []);

  const handleDragStart = (event: DragEvent) => {
    if (isRoot) {
      event.preventDefault();
      return;
    }
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", path);
    dispatch({ type: "set_drag", source: path, target: null });
  };

  const handleDragEnd = () => {
    dispatch({ type: "set_drag", source: null, target: null });
  };

  const dropFolderPath = isFolder ? path : getParentPath(path);

  const handleDragOver = (event: DragEvent) => {
    const { source, target } = actions.drag();
    if (source) {
      if (actions.actedOn(source).some((dragged) => isDescendantPath(dragged, dropFolderPath))) {
        event.stopPropagation();
        allowFileManagerDrop(event, "none");
        if (target) {
          dispatch({ type: "set_drag", source, target: null });
        }
        return;
      }
      allowFileManagerDrop(event, "move");
      event.stopPropagation();
      if (target !== dropFolderPath) {
        dispatch({ type: "set_drag", source, target: dropFolderPath });
      }
      return;
    }

    allowFileManagerDrop(event, "copy");
    event.stopPropagation();
    if (target !== dropFolderPath) {
      dispatch({ type: "set_drag", source: null, target: dropFolderPath });
    }
  };

  const handleDrop = (event: DragEvent) => {
    event.preventDefault();
    event.stopPropagation();

    if (beginOsFileImport(event, dropFolderPath, actions.importOsDrop, actions.showError)) {
      dispatch({ type: "set_drag", source: null, target: null });
      return;
    }

    const from = actions.drag().source ?? event.dataTransfer.getData("text/plain");
    const dragged = from ? actions.actedOn(from) : [];
    if (dragged.length > 0 && !dragged.some((one) => isDescendantPath(one, dropFolderPath))) {
      actions.movePaths(dragged, dropFolderPath);
    }
    dispatch({ type: "set_drag", source: null, target: null });
  };

  const finishRename = (fromBlur = false) => {
    if (renameError) {
      if (fromBlur) dispatch({ type: "cancel_rename" });
      return;
    }
    actions.commitRename(path, typedName, isNewFile && !fromBlur);
  };

  return (
    <div
      data-tree-row=""
      data-tree-path={path}
      role={isRenaming ? undefined : "button"}
      tabIndex={isRenaming ? -1 : 0}
      aria-pressed={selectable ? isSelected : undefined}
      draggable={!isRoot && !isRenaming && !isPending && !isQueueSlot}
      onMouseDown={(event) => {
        // A Shift range is a selection, not a text selection.
        if (event.shiftKey && selectable) event.preventDefault();
      }}
      onClick={handleClick}
      onKeyDown={handleKeyDown}
      onDragStart={handleDragStart}
      onDragEnd={handleDragEnd}
      onDragEnter={handleDragOver}
      onDragOver={handleDragOver}
      onDrop={handleDrop}
      onContextMenu={handleContextMenu}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={clearLongPress}
      onPointerCancel={clearLongPress}
      onPointerLeave={clearLongPress}
      className={[
        "grid w-full min-w-0 cursor-pointer items-center gap-x-0.5 py-1 text-left text-xs outline-none transition-colors",
        isSelected
          ? "bg-[color-mix(in_srgb,var(--on-surface)_6%,transparent)] text-on-surface hover:bg-surface-container-highest"
          : "text-on-surface-variant hover:bg-surface-container-highest hover:text-on-surface",
        "focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-[var(--accent)]",
        isFocused ? "ring-1 ring-inset ring-[var(--accent)]/60" : "",
        isDragging ? "opacity-50" : "",
        isProcessing ? "animate-pulse" : isPending ? "opacity-75" : "",
        dropZone ? DROP_ZONE_ROUNDING[dropZone] : "",
      ].join(" ")}
      aria-busy={isProcessing ? true : undefined}
      style={{
        gridTemplateColumns: ROW_GRID,
        paddingLeft: `${depth * DEPTH_INDENT_PX + 2}px`,
        boxShadow: dropZone ? DROP_ZONE_SHADOW[dropZone] : undefined,
      }}
    >
      {isFolder ? (
        <Icon
          name="chevron-down"
          size={13}
          className={[
            "shrink-0 text-on-surface-variant transition-transform",
            isExpanded ? "" : "-rotate-90",
          ].join(" ")}
        />
      ) : (
        <span className="shrink-0" aria-hidden />
      )}
      <Icon
        name={isFolder ? "folder" : "file"}
        size={14}
        className={[
          "shrink-0",
          pathKind === "created"
            ? "text-[var(--vault-status-open)]"
            : pathKind === "modified"
              ? "text-[var(--accent)]"
              : "text-on-surface-variant",
        ].join(" ")}
      />
      {isRenaming ? (
        <div className="min-w-0">
          <input
            autoFocus
            value={renameValue}
            maxLength={LOGICAL_FILE_NAME_MAX_BYTES}
            onChange={(e) => setRenameValue(e.target.value)}
            onFocus={(e) => {
              const { start, end } = renameSelection(e.currentTarget.value, isNewFile);
              e.currentTarget.setSelectionRange(start, end);
            }}
            onBlur={() => finishRename(true)}
            autoComplete="off"
            spellCheck={false}
            aria-invalid={renameError ? true : undefined}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Enter") {
                e.preventDefault();
                finishRename();
              }
              if (e.key === "Escape") {
                e.preventDefault();
                dispatch({ type: "cancel_rename" });
              }
            }}
            onClick={(e) => e.stopPropagation()}
            className="min-w-0 w-full rounded bg-surface-container-highest px-1.5 py-0.5 text-xs text-on-surface outline-none ring-1 ring-[var(--accent)]"
          />
          {renameError ? (
            <p role="alert" className="mt-0.5 text-[10px] leading-tight text-on-error-container">
              {t(fileNameErrorI18nKey(renameError))}
            </p>
          ) : null}
        </div>
      ) : (
        <span className="flex min-w-0 items-center gap-1.5 overflow-hidden">
          {isQueueSlot ? (
            <span className="min-w-0 truncate italic">
              {t("modal.file_manager.import.folder_pending")}
            </span>
          ) : isWalkPlaceholder ? (
            <span className="h-2.5 w-24 shrink-0 rounded bg-on-surface-variant/20" aria-hidden />
          ) : (
            <span className="min-w-0 truncate">{name}</span>
          )}
          {isDirty ? (
            <span className="size-1.5 shrink-0 rounded-full bg-on-surface" aria-hidden />
          ) : null}
          {problemMark ? <ProblemMark mark={problemMark} /> : null}
          {folderMark === "all" || folderMark === "some" ? (
            <FolderMark partial={folderMark === "some"} />
          ) : null}
        </span>
      )}
    </div>
  );
});

function ProblemMark({ mark }: { mark: FileProblemMark }) {
  const { t } = useTranslation();
  const label = t(FILE_PROBLEM_MARK_I18N_KEYS[mark]);
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      className={[
        "shrink-0 text-[var(--vault-status-recovery)]",
        mark === "inside" ? "opacity-60" : "",
      ].join(" ")}
    >
      <Icon name="warning" size={11} aria-hidden />
    </span>
  );
}

/**
 * Says how many files cannot be read, and shows only them in the explorer or
 * every file again.
 */
function FileProblemsBar({ fm }: { fm: FileManagerApi }) {
  const { t } = useTranslation();
  const { problems, only, show } = fm.explorerProblems;
  if (!problems) return null;
  const count = problems.files.size;
  return (
    <div
      role="status"
      className="flex shrink-0 flex-wrap items-center gap-x-1.5 gap-y-1 px-2 pb-1 text-[11px] leading-snug text-on-surface-variant"
    >
      <div className="flex min-w-0 flex-1 basis-[7rem] items-center gap-1.5">
        <Icon
          name="warning"
          size={11}
          className="shrink-0 text-[var(--vault-status-recovery)]"
          aria-hidden
        />
        <span className="min-w-0 break-words">
          {t(
            only
              ? "modal.file_manager.explorer.problems_shown"
              : "modal.file_manager.explorer.problems_found",
            { count },
          )}
        </span>
      </div>
      <button
        type="button"
        aria-pressed={only}
        onClick={() => show(!only)}
        className="ml-auto shrink-0 rounded px-1 font-medium text-on-surface outline-none hover:bg-surface-container-highest focus-visible:ring-1 focus-visible:ring-[var(--accent)]"
      >
        {t(
          only
            ? "modal.file_manager.explorer.problems_show_all"
            : "modal.file_manager.explorer.problems_show",
        )}
      </button>
    </div>
  );
}

/** Independent rows keep Stop and its confirmation attached to the right operation. */
export function FileWorkBars({ fm }: { fm: FileManagerApi }) {
  return (
    <>
      {fm.deleteWork ? (
        <FileWorkBar work={fm.deleteWork} onStop={fm.stopDeletes} kind="delete" />
      ) : null}
      {fm.importWork ? (
        <FileWorkBar
          key={fm.importWork.startedAt}
          work={fm.importWork}
          onStop={fm.stopImports}
          kind="import"
        />
      ) : null}
    </>
  );
}

type FileWorkBarProps = { onStop: () => void } & (
  | { kind: "delete"; work: NonNullable<FileManagerApi["deleteWork"]> }
  | { kind: "import"; work: NonNullable<FileManagerApi["importWork"]> }
);

function FileWorkBar({ work, kind, onStop }: FileWorkBarProps) {
  const { t } = useTranslation();
  const deleting = kind === "delete";
  const asked = useElapsed(deleting ? work.requestedAt : work.startedAt);
  const [confirmStopOpen, setConfirmStopOpen] = useState(false);

  useEffect(() => {
    if (work.stoppingSince !== null) setConfirmStopOpen(false);
  }, [work.stoppingSince]);

  if (!asked?.visible) return null;
  return (
    <>
      <div
        role="status"
        className="flex shrink-0 flex-wrap items-center gap-x-1.5 gap-y-1 px-2 pb-1 text-[11px] leading-snug text-on-surface-variant"
      >
        <div className="flex min-w-0 flex-1 basis-[7.5rem] items-center gap-1.5">
          <Icon name={deleting ? "trash" : "arrow-up"} size={11} className="shrink-0" aria-hidden />
          <span className="min-w-0 truncate">
            {t(deleting ? "modal.file_manager.deleting" : "modal.file_manager.importing")}
          </span>
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          {work.startedAt === null ? (
            <span className="shrink-0">{t("vault.status.queued")}</span>
          ) : work.stoppingSince === null ? (
            <ElapsedTime startedAt={work.startedAt} layout="inline" />
          ) : null}
          <JobStopButton
            stoppingSince={work.stoppingSince}
            stoppable={!deleting || work.stoppable}
            onStop={deleting ? () => setConfirmStopOpen(true) : onStop}
            size="sm"
          />
        </div>
      </div>
      {deleting ? (
        <DeleteNowModal
          open={confirmStopOpen && work.stoppingSince === null}
          subject="files"
          onCancel={() => setConfirmStopOpen(false)}
          onConfirm={() => {
            setConfirmStopOpen(false);
            onStop();
          }}
        />
      ) : null}
    </>
  );
}

/** Data the vault found unclaimed, and the way to the window that reviews it. */
function UnclaimedFilesBar({ fm }: { fm: FileManagerApi }) {
  const { t } = useTranslation();
  const { summary, show } = fm.unclaimed;
  if (!summary) return null;
  return (
    <div
      role="status"
      className="flex shrink-0 flex-wrap items-center gap-x-1.5 gap-y-1 px-2 pb-1 text-[11px] leading-snug text-on-surface-variant"
    >
      <div className="flex min-w-0 flex-1 basis-[7rem] items-center gap-1.5">
        <Icon name="archive" size={11} className="shrink-0" aria-hidden />
        <span className="min-w-0 break-words">
          {summary.files.length > 0
            ? t("modal.file_manager.unclaimed.bar_files", { count: summary.files.length })
            : t("modal.file_manager.unclaimed.bar_pieces", {
                size: formatBytes(summary.pieceBytes),
              })}
        </span>
      </div>
      <button
        type="button"
        onClick={() => show(true)}
        className="ml-auto shrink-0 rounded px-1 font-medium text-on-surface outline-none hover:bg-surface-container-highest focus-visible:ring-1 focus-visible:ring-[var(--accent)]"
      >
        {t("modal.file_manager.unclaimed.review")}
      </button>
    </div>
  );
}

function FolderMark({ partial }: { partial: boolean }) {
  const { t } = useTranslation();
  const label = t(
    partial
      ? "modal.file_manager.explorer.partly_in_folder"
      : "modal.file_manager.explorer.in_folder",
  );
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      className={[
        "ml-auto mr-1 shrink-0 text-on-surface-variant",
        partial ? "opacity-50" : "",
      ].join(" ")}
    >
      <Icon name="plaintext" size={11} aria-hidden />
    </span>
  );
}

const TREE_SKELETON_ROWS = [
  { depth: 0, width: "w-24" },
  { depth: 0, width: "w-32" },
  { depth: 1, width: "w-20" },
  { depth: 1, width: "w-28" },
  { depth: 0, width: "w-16" },
  { depth: 0, width: "w-24" },
] as const;

function FileTreeSkeleton({ label }: { label: string }) {
  return (
    <div role="status" aria-label={label} className="animate-pulse motion-reduce:animate-none">
      {TREE_SKELETON_ROWS.map((row, index) => (
        <div
          key={index}
          aria-hidden
          className="grid items-center gap-x-0.5 py-1"
          style={{
            gridTemplateColumns: ROW_GRID,
            paddingLeft: `${row.depth * DEPTH_INDENT_PX + 2}px`,
          }}
        >
          <span />
          <span className="size-3.5 rounded-sm bg-on-surface-variant/20" />
          <span className={`h-2.5 rounded bg-on-surface-variant/20 ${row.width}`} />
        </div>
      ))}
    </div>
  );
}

/**
 * The row under an expanded folder core has not listed yet: a one-row
 * skeleton, at once and as tall as a row, so the rows that land take its place
 * without moving anything; or why the listing failed, with Retry.
 */
function FolderStatusRow({
  path,
  depth,
  status,
  onRetry,
}: {
  path: string;
  depth: number;
  status: "loading" | "failed";
  onRetry: (path: string) => void;
}) {
  const { t } = useTranslation();
  if (status === "loading") {
    return (
      <div
        data-tree-row=""
        role="status"
        aria-label={t("modal.file_manager.explorer.loading")}
        className="grid animate-pulse items-center gap-x-0.5 py-1 text-xs motion-reduce:animate-none"
        style={{
          gridTemplateColumns: ROW_GRID,
          paddingLeft: `${depth * DEPTH_INDENT_PX + 2}px`,
        }}
      >
        <span aria-hidden />
        <span aria-hidden className="size-3.5 rounded-sm bg-on-surface-variant/20" />
        <span aria-hidden className="flex h-4 items-center">
          <span className="h-2.5 w-24 rounded bg-on-surface-variant/20" />
        </span>
      </div>
    );
  }
  return (
    <div
      data-tree-row=""
      role="alert"
      className="flex min-w-0 items-center gap-2 py-1 text-xs text-on-surface-variant"
      style={{ paddingLeft: `${depth * DEPTH_INDENT_PX + 2 + 28}px` }}
    >
      <span className="min-w-0 truncate">
        {t("modal.file_manager.explorer.folder_load_failed")}
      </span>
      <Button variant="ghost" size="sm" onClick={() => onRetry(path)}>
        {t("action.retry")}
      </Button>
    </div>
  );
}

/**
 * Every visible row, flat and depth first, drawn only where the explorer's
 * view is (`useRowWindow`): the rest is room, so a folder of any size draws a
 * screen of rows. A row draws again only when its own marks change: typing, a
 * divider drag, or opening another file leave the rest. A search shows core's
 * matches with the folders that lead to them, open. Those folders collapse for
 * that search only; the saved ones stay as they are. Showing only the files
 * that cannot be read takes the place of a search.
 */
function FileTreeRows({
  fm,
  search,
  scrollRef,
}: {
  fm: FileManagerApi;
  search: string;
  scrollRef: RefObject<HTMLElement | null>;
}) {
  const { t } = useTranslation();
  const {
    displayTree,
    folderPresence,
    workspace,
    pendingImportPaths,
    processingImportPaths,
    explorerProblems,
    searchResults,
    failedFolders,
  } = fm;
  const problems = explorerProblems.problems;
  const problemsOnly = explorerProblems.only && problems !== null;
  const searching = !problemsOnly && search.trim().length > 0;
  const { collapsed: searchCollapsed, toggle: toggleSearchFolder } = useSearchCollapsedFolders(
    fm.vaultId,
    search,
  );
  const fmRef = useRef(fm);
  fmRef.current = fm;
  const toggleFolderRef = useRef<(path: string) => void>(() => undefined);
  toggleFolderRef.current = (path) => {
    if (searching) toggleSearchFolder(path);
    else fm.dispatch({ type: "toggle_folder", path });
  };
  /** The rows of the list a group can hold, in order: what a range, a step, or select-all walks. */
  const selectableRef = useRef<readonly string[]>([]);
  const scrollRefRef = useRef(scrollRef);
  scrollRefRef.current = scrollRef;
  const [actions] = useState<FileTreeRowActions>(() => ({
    dispatch: (action) => fmRef.current.dispatch(action),
    toggleFolder: (path) => toggleFolderRef.current(path),
    openFile: (path) => fmRef.current.openFile(path),
    commitRename: (path, name, thenWrite) => fmRef.current.commitRename(path, name, thenWrite),
    movePaths: (fromPaths, toFolderPath) => fmRef.current.movePaths(fromPaths, toFolderPath),
    requestDelete: (paths) => fmRef.current.requestDelete(paths),
    importOsDrop: (parentPath, snapshot) => fmRef.current.importOsDrop(parentPath, snapshot),
    showError: (error) => fmRef.current.showError(error),
    drag: () => ({
      source: fmRef.current.workspace.dragSourcePath,
      target: fmRef.current.workspace.dropTargetPath,
    }),
    actedOn: (path) => pathsActedOn(path, fmRef.current.workspace.selectedPaths),
    select: (path, { toggle, range }) => {
      const { dispatch, workspace } = fmRef.current;
      if (range) {
        dispatch({
          type: "select_paths",
          paths: rangeBetween(selectableRef.current, workspace.selectionAnchor, path),
          focus: path,
          additive: toggle,
        });
        return true;
      }
      if (toggle) {
        dispatch({ type: "toggle_selected", path });
        return true;
      }
      dispatch({ type: "select_path", path });
      return false;
    },
    step: (path, by, extend) => {
      const rows = selectableRef.current;
      const next = rows[rows.indexOf(path) + by];
      if (!next) return;
      const { dispatch, workspace } = fmRef.current;
      if (extend) {
        const anchor = workspace.selectionAnchor ?? path;
        dispatch({
          type: "select_paths",
          paths: rangeBetween(rows, anchor, next),
          focus: next,
          additive: false,
        });
      } else {
        dispatch({ type: "select_path", path: next });
      }
      // The next row is within the drawn window's margin, so it is in the DOM.
      const row = [
        ...(scrollRefRef.current.current?.querySelectorAll<HTMLElement>("[data-tree-path]") ?? []),
      ].find((element) => element.dataset.treePath === next);
      row?.focus();
      row?.scrollIntoView?.({ block: "nearest" });
    },
    selectAll: (focus) =>
      fmRef.current.dispatch({
        type: "select_paths",
        paths: [...selectableRef.current],
        focus,
        additive: false,
      }),
  }));
  const [retryFolder] = useState(() => (path: string) => fmRef.current.retryFolder(path));

  // A new file is named in its own row, so it stays in the results whatever its name.
  const searchTree = useMemo(() => {
    const answer = searchResults.tree;
    const renaming = workspace.renamingPath;
    if (!answer || !renaming) return answer;
    return ensureNodeAtPath(answer, renaming, findNode(displayTree, renaming)?.type ?? "file");
  }, [displayTree, searchResults.tree, workspace.renamingPath]);

  const rows = useMemo<ExplorerRow[]>(
    () =>
      problemsOnly && problems
        ? fileProblemRows(displayTree.name, problems, workspace.expandedPaths)
        : searching
          ? searchTree
            ? searchResultRows(searchTree, {
                renamingPath: workspace.renamingPath,
                collapsed: searchCollapsed,
              })
            : []
          : visibleTreeRows(displayTree, workspace.expandedPaths, failedFolders),
    [
      displayTree,
      failedFolders,
      problems,
      problemsOnly,
      searchCollapsed,
      searchTree,
      searching,
      workspace.expandedPaths,
      workspace.renamingPath,
    ],
  );
  const selectable = useMemo(
    () => selectableRowPaths(rows, pendingImportPaths),
    [pendingImportPaths, rows],
  );
  selectableRef.current = selectable;
  const selectableSet = useMemo(() => new Set(selectable), [selectable]);
  const expanded = useMemo(() => new Set(workspace.expandedPaths), [workspace.expandedPaths]);
  const dirty = useMemo(() => new Set(workspace.dirtyPaths), [workspace.dirtyPaths]);
  const selected = useMemo(() => new Set(workspace.selectedPaths), [workspace.selectedPaths]);
  const focused = workspace.selectedPaths.length >= 2 ? workspace.selectedPath : null;
  const dragged = useMemo(
    () =>
      new Set(
        workspace.dragSourcePath
          ? pathsActedOn(workspace.dragSourcePath, workspace.selectedPaths)
          : [],
      ),
    [workspace.dragSourcePath, workspace.selectedPaths],
  );
  const dropZones = useMemo(
    () => treeDropZoneEdges(nodeRows(rows), workspace.dropTargetPath),
    [rows, workspace.dropTargetPath],
  );
  const { start, end, before, after } = useRowWindow(scrollRef, rows.length);
  const { renamingPath, namingNewFile, sessionCreatedPaths, sessionModifiedPaths, dirtyPaths } =
    workspace;
  const searchWaiting = searching && !searchTree;
  const searchFailed = searchResults.failed;
  const searchTruncated = searching && searchResults.truncated;
  const retrySearch = searchResults.retry;

  // The same elements while nothing a row shows changed, so React skips them all.
  return useMemo(() => {
    const kinds = { sessionCreatedPaths, sessionModifiedPaths, dirtyPaths };
    const rowProps = (path: string, name: string, isFolder: boolean, depth: number) => {
      const isWalkPlaceholder = isImportWalkPlaceholderPath(path);
      const isQueueSlot = isImportQueueSlotPath(path);
      return {
        path,
        name,
        isFolder,
        depth,
        isExpanded: isFolder && (searching ? !searchCollapsed.has(path) : expanded.has(path)),
        isSelected: selected.has(path),
        isFocused: focused === path,
        selectable: selectableSet.has(path),
        isDirty: !isFolder && dirty.has(path),
        pathKind: sessionPathKind(kinds, path),
        isRenaming: renamingPath === path,
        isNewFile: namingNewFile && renamingPath === path,
        isDragging: dragged.has(path),
        dropZone: dropZones.get(path) ?? null,
        isPending: pendingImportPaths.has(path),
        isWalkPlaceholder,
        isQueueSlot,
        isProcessing: processingImportPaths.has(path) || isWalkPlaceholder || isQueueSlot,
        folderMark: folderPresence?.get(path) ?? null,
        problemMark: fileProblemMark(problems, path),
        actions,
      };
    };
    if (searchWaiting) {
      return searchFailed ? (
        <div role="alert" className="flex flex-col items-start gap-2 px-3 py-2">
          <p className="text-xs text-on-surface-variant">
            {t("modal.file_manager.explorer.search_failed")}
          </p>
          <Button variant="ghost" size="sm" onClick={retrySearch}>
            {t("action.retry")}
          </Button>
        </div>
      ) : (
        <SearchWaiting label={t("modal.file_manager.explorer.loading")} />
      );
    }
    if (rows.length === 0 && searching) {
      return (
        <p role="status" className="px-3 py-2 text-xs text-on-surface-variant">
          {t("modal.file_manager.explorer.search_empty")}
        </p>
      );
    }
    if (rows.length === 0) {
      // An empty vault shows its root folder.
      return <FileTreeRow {...rowProps("/", displayTree.name, displayTree.type === "folder", 0)} />;
    }
    return (
      <>
        {before > 0 ? <div aria-hidden style={{ height: `${before}px` }} /> : null}
        {rows
          .slice(start, end)
          .map((row) =>
            isTreeStatusRow(row) ? (
              <FolderStatusRow
                key={`status:${row.path}`}
                path={row.path}
                depth={row.depth}
                status={row.status}
                onRetry={retryFolder}
              />
            ) : (
              <FileTreeRow
                key={row.path}
                {...rowProps(row.path, row.node.name, row.node.type === "folder", row.depth)}
              />
            ),
          )}
        {after > 0 ? <div aria-hidden style={{ height: `${after}px` }} /> : null}
        {searchTruncated ? (
          <p role="status" className="px-3 py-2 text-xs text-on-surface-variant">
            {t("modal.file_manager.explorer.search_truncated", {
              count: String(EXPLORER_SEARCH_MATCH_LIMIT),
            })}
          </p>
        ) : null}
      </>
    );
  }, [
    actions,
    after,
    before,
    dirty,
    dirtyPaths,
    displayTree,
    dragged,
    dropZones,
    end,
    expanded,
    folderPresence,
    namingNewFile,
    pendingImportPaths,
    problems,
    processingImportPaths,
    renamingPath,
    retryFolder,
    retrySearch,
    rows,
    searchCollapsed,
    searchFailed,
    searchTruncated,
    searchWaiting,
    searching,
    selectableSet,
    selected,
    focused,
    sessionCreatedPaths,
    sessionModifiedPaths,
    start,
    t,
  ]);
}

/** A search on its way to core: the loading skeleton, once it takes longer than a moment. */
function SearchWaiting({ label }: { label: string }) {
  const { visible } = useOperationLimit(true);
  return visible ? <FileTreeSkeleton label={label} /> : null;
}

/** Icon + "Explorer" hide the explorer; the icon alone (in the tab bar) shows it again. */
export function ExplorerToggle({ fm, showLabel }: { fm: FileManagerApi; showLabel: boolean }) {
  const { t } = useTranslation();
  const collapsed = fm.workspace.explorerCollapsed;
  const label = t(
    collapsed ? "modal.file_manager.explorer.show" : "modal.file_manager.explorer.hide",
  );
  return (
    <button
      type="button"
      onClick={() => fm.dispatch({ type: "set_explorer_collapsed", collapsed: !collapsed })}
      aria-label={label}
      aria-expanded={!collapsed}
      title={label}
      className={[
        "flex text-on-surface-variant transition-colors hover:bg-surface-container-highest hover:text-on-surface",
        // Wrapping is decided on the icon-only basis, so the label truncates away entirely before the actions wrap.
        showLabel
          ? "h-6 min-w-6 max-w-max flex-[1_1_1.5rem] items-center rounded"
          : "w-8 shrink-0 self-stretch items-start justify-center",
      ].join(" ")}
    >
      <span
        className={["flex w-6 shrink-0 justify-center", showLabel ? "" : "h-8 items-center"].join(
          " ",
        )}
      >
        <Icon name="sidebar" size={14} />
      </span>
      {showLabel ? (
        <span className="min-w-0 truncate font-mono text-[10px] font-medium uppercase tracking-widest">
          {t("modal.file_manager.explorer.title")}
        </span>
      ) : null}
    </button>
  );
}

export function FileTreePanel({ fm, paneRef, splitPercent, layout }: FileTreePanelProps) {
  const { t } = useTranslation();
  // A tree that loads fast never flashes its skeleton.
  const treeLoading = useOperationLimit(fm.treeStatus === "loading");
  const searchInputRef = useRef<HTMLInputElement>(null);
  const { explorerSearchOpen: searchOpen, explorerSearchQuery: search } = fm.workspace;
  const rowsScrollRef = useRef<HTMLElement>(null);
  const searchAtWork = !searchOpen && search.trim().length > 0;
  const { focusRef: searchFocusRef, focusTick: searchFocusTick } = fm.explorerSearch;
  // Also on mount: the empty editor's Find files shows a hidden explorer with its bar open.
  useEffect(() => {
    if (!searchOpen || !searchFocusRef.current) return;
    searchFocusRef.current = false;
    searchInputRef.current?.focus();
  }, [searchFocusRef, searchFocusTick, searchOpen]);
  const extent = `${splitPercent}%`;
  const paneStyle: CSSProperties = {
    ...(layout === "column"
      ? { height: extent, width: "100%" }
      : { width: extent, height: "100%" }),
    display: splitPercent === 0 ? "none" : undefined,
  };

  const openRootContextMenu = (clientX: number, clientY: number) => {
    fm.dispatch({ type: "set_context_menu", menu: { x: clientX, y: clientY, path: "/" } });
    fm.dispatch({ type: "select_path", path: "/" });
  };

  const handleNavContextMenu = (event: MouseEvent) => {
    if (event.target !== event.currentTarget) return;
    event.preventDefault();
    openRootContextMenu(event.clientX, event.clientY);
  };

  const handleNavDragOver = (event: DragEvent) => {
    if (event.target !== event.currentTarget) return;

    const source = fm.workspace.dragSourcePath;
    if (source) {
      const dragged = pathsActedOn(source, fm.workspace.selectedPaths);
      if (dragged.every((path) => getParentPath(path) === "/")) {
        allowFileManagerDrop(event, "none");
        return;
      }
      allowFileManagerDrop(event, "move");
      if (fm.workspace.dropTargetPath !== "/") {
        fm.dispatch({ type: "set_drag", source, target: "/" });
      }
      return;
    }

    allowFileManagerDrop(event, "copy");
    if (fm.workspace.dropTargetPath !== "/") {
      fm.dispatch({ type: "set_drag", source: null, target: "/" });
    }
  };

  const handleNavDragLeave = (event: DragEvent) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    if (fm.workspace.dropTargetPath !== null) {
      fm.dispatch({ type: "set_drag", source: fm.workspace.dragSourcePath, target: null });
    }
  };

  const dragActive = fm.workspace.dragSourcePath !== null || fm.workspace.dropTargetPath !== null;
  useEffect(() => {
    if (!dragActive) return;
    const clearDrag = () => fm.dispatch({ type: "set_drag", source: null, target: null });
    const onPointerMove = (event: PointerEvent) => {
      // No HTML5 drag can stay active once the pointer moves with no buttons held
      // (catches missed dragleave/dragend events on Linux X11/Wayland).
      if ((event.buttons ?? 0) === 0) clearDrag();
    };
    window.addEventListener("dragend", clearDrag);
    window.addEventListener("drop", clearDrag);
    window.addEventListener("pointerdown", clearDrag);
    window.addEventListener("pointermove", onPointerMove);
    return () => {
      window.removeEventListener("dragend", clearDrag);
      window.removeEventListener("drop", clearDrag);
      window.removeEventListener("pointerdown", clearDrag);
      window.removeEventListener("pointermove", onPointerMove);
    };
  }, [dragActive, fm]);

  const handleNavDrop = (event: DragEvent) => {
    if (event.target !== event.currentTarget) return;

    event.preventDefault();

    if (beginOsFileImport(event, "/", fm.importOsDrop, fm.showError)) {
      fm.dispatch({ type: "set_drag", source: null, target: null });
      return;
    }

    const from = fm.workspace.dragSourcePath ?? event.dataTransfer.getData("text/plain");
    if (from) fm.movePaths(pathsActedOn(from, fm.workspace.selectedPaths), "/");
    fm.dispatch({ type: "set_drag", source: null, target: null });
  };

  const rootDropActive = fm.workspace.dropTargetPath === "/";

  return (
    <aside
      ref={paneRef}
      style={paneStyle}
      className="flex min-h-0 min-w-0 shrink-0 flex-col overflow-hidden bg-surface-container"
    >
      {/*
        Refresh (when an unlocked folder is attached) and Search follow the
        label, apart from the actions. The label truncates first; once only its
        icon is left, the actions wrap by group (create, import) and spread
        evenly across their own rows, under the search field.
      */}
      <div className="flex shrink-0 flex-wrap items-center gap-y-0.5 px-1 pb-0.5 pt-1 [container-type:inline-size]">
        <ExplorerToggle fm={fm} showLabel />
        <div className="mr-2 flex shrink-0">
          {fm.osFolderAvailable ? (
            <ExplorerToolButton
              icon="refresh"
              label={t("modal.file_manager.explorer.refresh")}
              spinning={fm.refreshing}
              onClick={() => void fm.refreshExplorer()}
            />
          ) : null}
          <ExplorerToolButton
            icon="search"
            label={t(
              searchAtWork
                ? "modal.file_manager.explorer.search_toggle_active"
                : "modal.file_manager.explorer.search_toggle",
            )}
            pressed={searchOpen}
            active={searchAtWork}
            onClick={fm.explorerSearch.toggle}
          />
        </div>
        {searchOpen ? (
          <div
            className={[
              "order-1 mb-0.5 min-w-0 basis-full",
              fm.osFolderAvailable
                ? "[@container(width<11rem)]:order-none"
                : "[@container(width<9.5rem)]:order-none",
            ].join(" ")}
          >
            <ExplorerSearch
              inputRef={searchInputRef}
              query={search}
              onQueryChange={(query) => fm.dispatch({ type: "set_explorer_search_query", query })}
              onClose={() => fm.explorerSearch.show(false)}
            />
          </div>
        ) : null}
        <div
          className={[
            "ml-auto flex max-w-full shrink-0 flex-wrap items-center justify-end",
            fm.osFolderAvailable
              ? "[@container(width<11rem)]:grow"
              : "[@container(width<9.5rem)]:grow",
          ].join(" ")}
        >
          <ExplorerActions fm={fm} variant="toolbar" />
        </div>
      </div>
      {fm.folderPresence?.get("/") === "none" ? (
        <p className="shrink-0 px-2 pb-1 text-[11px] leading-snug text-on-surface-variant">
          {t("modal.file_manager.explorer.folder_empty")}
        </p>
      ) : null}
      <FileWorkBars fm={fm} />
      <FileProblemsBar fm={fm} />
      <UnclaimedFilesBar fm={fm} />
      <nav
        ref={rowsScrollRef}
        className={[
          "min-h-0 flex-1 overflow-y-auto overscroll-y-contain pb-1.5 pt-0",
          rootDropActive ? "ring-1 ring-inset ring-[var(--accent)]" : "",
        ].join(" ")}
        aria-label={t("modal.file_manager.explorer.title")}
        onContextMenu={handleNavContextMenu}
        onDragEnter={handleNavDragOver}
        onDragOver={handleNavDragOver}
        onDragLeave={handleNavDragLeave}
        onDrop={handleNavDrop}
        aria-busy={fm.treeStatus === "loading" ? true : undefined}
      >
        {fm.treeStatus === "loading" ? (
          treeLoading.visible ? (
            <FileTreeSkeleton label={t("modal.file_manager.explorer.loading")} />
          ) : null
        ) : fm.treeStatus === "error" ? (
          <div role="alert" className="flex flex-col items-start gap-2 px-3 py-2">
            <p className="text-xs text-on-surface-variant">
              {t("modal.file_manager.explorer.load_failed")}
            </p>
            <Button variant="ghost" size="sm" onClick={fm.retryTree}>
              {t("action.retry")}
            </Button>
          </div>
        ) : (
          <FileTreeRows fm={fm} search={search} scrollRef={rowsScrollRef} />
        )}
      </nav>
    </aside>
  );
}
