import { memo, useCallback, useLayoutEffect, useRef, useState, type DragEvent } from "react";
import { useMediaQuery } from "@/lib/useMediaQuery";
import { useFileManager } from "../FileManagerContext";
import { FileEditorPane } from "../editor/FileEditorPane";
import { FileManagerDialogs } from "../dialogs/FileManagerDialogs";
import { FileManagerTabBar } from "../editor/FileManagerTabBar";
import { FileTreeContextMenu } from "../tree/FileTreeContextMenu";
import { ExplorerToggle, FileTreePanel, FileWorkBars } from "../tree/FileTreePanel";
import { PaneResizeHandle } from "./PaneResizeHandle";
import {
  TREE_SPLIT_MAX_PERCENT,
  TREE_SPLIT_MIN_PERCENT,
  type DeleteMode,
  type FileManagerEntry,
  type VaultWorkspaceAction,
} from "@upriv/shared";
import {
  useFileManagerEntry,
  useTreeSplitDrag,
  useWorkspacePersistence,
} from "@upriv/shared/react";
import { hasUnsavedEditableTabs, useVaultFileManager } from "../hooks/useVaultFileManager";
import { useTranslation } from "@/i18n";
import { useVaultFileSystemService } from "@/platform/services";
import { allowFileManagerDrop, beginOsFileImport } from "../lib/osFileDrop";
import { useVaultClipboardEvents } from "../lib/vaultClipboard";
import { osFileImportParentPath } from "../lib/osFileImportTarget";
import { useNativeOsFileDrop } from "../hooks/useNativeOsFileDrop";

interface FileManagerWorkspaceProps {
  vaultId: string;
  active?: boolean;
  /** The vault's Overwriting setting. */
  overwrite: DeleteMode;
  onDismissConfirmed: (vaultId: string) => void;
}

/** One vault's file manager. It draws again for that vault's changes only. */
export const FileManagerWorkspace = memo(function FileManagerWorkspace({
  vaultId,
  ...props
}: FileManagerWorkspaceProps) {
  const entry = useFileManagerEntry(vaultId);
  return entry ? <OpenFileManagerWorkspace entry={entry} {...props} /> : null;
});

function OpenFileManagerWorkspace({
  entry,
  active = true,
  overwrite,
  onDismissConfirmed,
}: Omit<FileManagerWorkspaceProps, "vaultId"> & { entry: FileManagerEntry }) {
  const vaultId = entry.vaultId;
  const { t } = useTranslation();
  const { dispatchWorkspace } = useFileManager();
  const fs = useVaultFileSystemService();
  const containerRef = useRef<HTMLDivElement>(null);
  const explorerRef = useRef<HTMLElement>(null);
  const [containerSize, setContainerSize] = useState(0);
  const isMobile = useMediaQuery("(max-width: 767px)");
  const axis = isMobile ? "y" : "x";

  const dispatch = useCallback(
    (action: VaultWorkspaceAction) => dispatchWorkspace(vaultId, action),
    [dispatchWorkspace, vaultId],
  );
  const handleDismissConfirmed = useCallback(
    () => onDismissConfirmed(vaultId),
    [onDismissConfirmed, vaultId],
  );

  const fm = useVaultFileManager({
    entry,
    active,
    overwrite,
    dispatch,
    onDismissConfirmed: handleDismissConfirmed,
  });

  useWorkspacePersistence({
    vaultId,
    workspace: entry.workspace,
    fs,
    dispatch,
    layoutGeneration: entry.layoutGeneration,
    suspend: fm.importBusy,
    onTooNew: () => fm.showToast(t("modal.file_manager.workspace_too_new")),
  });

  const requestLink = fm.links.request;
  useLayoutEffect(() => {
    if (!active) return;
    return window.upriv?.onVaultLink?.((id, url, label, open) => {
      if (id === vaultId) requestLink(url, label, open);
    });
  }, [active, requestLink, vaultId]);

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const measure = () => {
      const rect = el.getBoundingClientRect();
      const next = axis === "y" ? rect.height : rect.width;
      setContainerSize((prev) => (Math.abs(prev - next) < 1 ? prev : next));
    };
    measure();

    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [axis]);

  // A move sizes the explorer through its style: drawing the workspace on every move is too slow.
  const paintExplorerExtent = useCallback(
    (visualPercent: number) => {
      const explorer = explorerRef.current;
      if (!explorer) return;
      explorer.style.display = visualPercent === 0 ? "none" : "";
      explorer.style[axis === "y" ? "height" : "width"] = `${visualPercent}%`;
    },
    [axis],
  );

  const split = useTreeSplitDrag({
    savedPercent: entry.workspace.treeSplitPercent,
    containerSize,
    axis,
    dispatch,
    onDragFrame: paintExplorerExtent,
  });

  // A redraw during a drag would put the size from before the grab back.
  useLayoutEffect(() => {
    split.repaintDrag();
  });

  const explorerCollapsed = entry.workspace.explorerCollapsed;
  const clipboard = useVaultClipboardEvents(fm.copyText, () =>
    fm.showToast(t("modal.file_manager.markdown.copy_failed")),
  );

  useNativeOsFileDrop({
    enabled: active,
    getParentPath: () => osFileImportParentPath(fm.nodeAt, fm.workspace),
    isInternalDrag: () => Boolean(fm.workspace.dragSourcePath),
    importOsDrop: fm.importOsDrop,
    onImported: () => fm.dispatch({ type: "set_drag", source: null, target: null }),
    onError: fm.showError,
  });

  const handleWorkspaceDragOver = (event: DragEvent) => {
    allowFileManagerDrop(event, fm.workspace.dragSourcePath ? "move" : "copy");
  };

  const handleWorkspaceDrop = (event: DragEvent) => {
    beginOsFileImport(
      event,
      osFileImportParentPath(fm.nodeAt, fm.workspace),
      fm.importOsDrop,
      fm.showError,
    );
    fm.dispatch({ type: "set_drag", source: null, target: null });
  };

  return (
    // Every copy and cut in this vault's file manager, its menus and dialogs
    // included, goes through the vault's clipboard; `contents` keeps the layout.
    <div
      data-vault-links={vaultId}
      className="contents"
      onCopy={clipboard.onCopy}
      onCut={clipboard.onCut}
    >
      <div
        ref={containerRef}
        className="relative flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-surface-container-high md:flex-row"
        onDragEnter={active ? handleWorkspaceDragOver : undefined}
        onDragOver={active ? handleWorkspaceDragOver : undefined}
        onDrop={active ? handleWorkspaceDrop : undefined}
      >
        {explorerCollapsed ? null : (
          <>
            <FileTreePanel
              fm={fm}
              paneRef={explorerRef}
              splitPercent={split.visualPercent}
              layout={isMobile ? "column" : "row"}
            />
            <PaneResizeHandle
              axis={axis}
              value={split.percent}
              min={TREE_SPLIT_MIN_PERCENT}
              max={TREE_SPLIT_MAX_PERCENT}
              onDragStart={split.onDragStart}
              onDrag={split.onDrag}
              onDragEnd={split.onDragEnd}
              onNudge={split.commit}
            />
          </>
        )}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <FileManagerTabBar
            leading={explorerCollapsed ? <ExplorerToggle fm={fm} showLabel={false} /> : null}
            workspace={entry.workspace}
            onWorkspaceAction={dispatch}
            onDelete={(path) => fm.requestDelete([path])}
            onSaveFile={(path) => void fm.saveFile(path)}
            onSaveAll={() => void fm.saveAllFiles()}
            isPathPending={fm.isImportPending}
            showSave={hasUnsavedEditableTabs(fm)}
            saving={fm.saving}
            onSave={fm.saveAllFiles}
          />
          {explorerCollapsed ? <FileWorkBars fm={fm} /> : null}
          <FileEditorPane fm={fm} vaultName={entry.displayName} active={active} />
        </div>
      </div>
      <FileTreeContextMenu fm={fm} />
      <FileManagerDialogs fm={fm} promptsOpen={active} />
    </div>
  );
}
