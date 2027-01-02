import { Linking } from "react-native";
import { VaultLinkContext } from "./VaultLinkContext";
import { memo, useCallback, useLayoutEffect, useRef, useState } from "react";
import { StyleSheet, useWindowDimensions, View, type ViewStyle } from "react-native";
import {
  TREE_SPLIT_MAX_PERCENT,
  type DeleteMode,
  type FileManagerEntry,
  type VaultWorkspaceAction,
} from "@upriv/shared";
import {
  useFileManagerEntry,
  useTreeSplitDrag,
  useWorkspacePersistence,
} from "@upriv/shared/react";
import { useTheme } from "@/theme";
import { useTranslation } from "@/i18n";
import { useVaultFileSystemService } from "@/platform/services";
import { useFileManager } from "../FileManagerContext";
import { FileManagerDialogs } from "../dialogs/FileManagerDialogs";
import { FileEditorPane } from "../editor/FileEditorPane";
import type { FileEditorSearchHandle } from "../editor/FileEditorSearch";
import { FileManagerTabBar } from "../editor/FileManagerTabBar";
import { hasUnsavedEditableTabs, useVaultFileManager } from "../hooks/useVaultFileManager";
import {
  ExplorerToggle,
  FileTreePanel,
  FileWorkBars,
  type RenameFieldHandle,
} from "../tree/FileTreePanel";
import { PaneResizeHandle } from "./PaneResizeHandle";
import { useExplorerTyping } from "./useExplorerTyping";

/** Same breakpoint as desktop `md:` / `useMediaQuery("(max-width: 767px)")`. */
const NARROW_MAX_WIDTH = 767;

function treeSlotExtentStyle(extent: number | `${number}%`, narrow: boolean): ViewStyle {
  return narrow ? { height: extent, width: "100%" } : { width: extent, height: "100%" };
}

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
  const { colors } = useTheme();
  const { width: windowWidth } = useWindowDimensions();
  const isNarrow = windowWidth <= NARROW_MAX_WIDTH;
  const axis = isNarrow ? "y" : "x";
  const { dispatchWorkspace } = useFileManager();
  const treeSlotRef = useRef<View>(null);
  const searchRef = useRef<FileEditorSearchHandle>(null);
  const renameFieldRef = useRef<RenameFieldHandle>(null);
  const [containerSize, setContainerSize] = useState(0);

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

  const fs = useVaultFileSystemService();
  useWorkspacePersistence({
    layoutGeneration: entry.layoutGeneration,
    vaultId,
    workspace: entry.workspace,
    fs,
    dispatch,
    suspend: fm.importBusy,
    onTooNew: () => fm.showToast(t("modal.file_manager.workspace_too_new")),
  });

  // Moves resize the explorer through native props: a re-render per move is too slow.
  const paintTreeExtent = useCallback(
    (visualPercent: number, size: number) => {
      treeSlotRef.current?.setNativeProps({
        style: treeSlotExtentStyle(Math.round((size * visualPercent) / 100), isNarrow),
      });
    },
    [isNarrow],
  );

  const explorerTyping = useExplorerTyping();
  const split = useTreeSplitDrag({
    // Above the editor, the explorer's own share of the room the keyboard leaves
    // hides what a search finds.
    savedPercent:
      isNarrow && explorerTyping.typing ? TREE_SPLIT_MAX_PERCENT : entry.workspace.treeSplitPercent,
    containerSize,
    axis,
    dispatch,
    onDragFrame: paintTreeExtent,
  });

  // A redraw while the finger is down would put the pre-drag size back.
  // Apply the live size again before paint.
  useLayoutEffect(() => {
    split.repaintDrag();
  });

  const explorerCollapsed = entry.workspace.explorerCollapsed;
  const treeSlotStyle: ViewStyle = {
    ...treeSlotExtentStyle(
      containerSize > 0
        ? Math.round((containerSize * split.visualPercent) / 100)
        : `${split.visualPercent}%`,
      isNarrow,
    ),
    display: split.visualPercent === 0 ? "none" : undefined,
  };

  return (
    <VaultLinkContext.Provider
      value={(url, label = "") =>
        fm.links.request(url, label, (href) => {
          void Linking.openURL(href).catch(() => undefined);
        })
      }
    >
      <View
        collapsable={false}
        pointerEvents={active ? "auto" : "none"}
        style={[
          styles.root,
          isNarrow ? styles.rootColumn : styles.rootRow,
          { backgroundColor: colors.surfaceContainerHigh },
          active ? null : styles.inactive,
        ]}
        // Android keeps the focus of a field whose keyboard was put away, so
        // only a touch outside it tells that the person left it.
        onTouchStart={(event) => {
          searchRef.current?.blurIfOutside(event.nativeEvent.pageX, event.nativeEvent.pageY);
          renameFieldRef.current?.finish();
        }}
        onLayout={(event) => {
          const { width, height } = event.nativeEvent.layout;
          const size = axis === "y" ? height : width;
          setContainerSize((prev) => (size <= 0 || Math.abs(prev - size) < 1 ? prev : size));
        }}
      >
        {explorerCollapsed ? null : (
          <>
            <View
              ref={treeSlotRef}
              collapsable={false}
              style={[styles.treeSlot, treeSlotStyle]}
              {...explorerTyping.explorer}
            >
              <FileTreePanel fm={fm} active={active} renameFieldRef={renameFieldRef} />
            </View>
            <PaneResizeHandle
              axis={axis}
              onDragStart={split.onDragStart}
              onDrag={split.onDrag}
              onDragEnd={split.onDragEnd}
            />
          </>
        )}
        <View
          style={[styles.editorCol, { backgroundColor: colors.surfaceContainerHigh }]}
          {...explorerTyping.editor}
        >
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
          <FileEditorPane
            fm={fm}
            vaultName={entry.displayName}
            searchRef={searchRef}
            active={active}
          />
        </View>
      </View>
      <FileManagerDialogs fm={fm} promptsOpen={active} />
    </VaultLinkContext.Provider>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, minHeight: 0, minWidth: 0, overflow: "hidden", position: "relative" },
  inactive: { display: "none" },
  rootColumn: { flexDirection: "column" },
  rootRow: { flexDirection: "row" },
  treeSlot: { flexGrow: 0, flexShrink: 0, minWidth: 0, minHeight: 0, overflow: "hidden" },
  editorCol: { flex: 1, minHeight: 0, minWidth: 0, overflow: "hidden" },
});
