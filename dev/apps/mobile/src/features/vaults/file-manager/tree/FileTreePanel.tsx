import {
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type RefObject,
} from "react";
import {
  Animated,
  BackHandler,
  Easing,
  FlatList,
  Pressable,
  StyleSheet,
  Text,
  type TextInput,
  View,
  type GestureResponderEvent,
  type ListRenderItem,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ViewStyle,
} from "react-native";
import { AppTextInput } from "@/components/ui/AppTextInput";
import {
  dirtyPathsUnder,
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
  LOGICAL_FILE_NAME_MAX_BYTES,
  isTreeStatusRow,
  newFileName,
  pathsActedOn,
  renameSelection,
  searchResultRows,
  selectableRowPaths,
  sessionPathKind,
  topMostPaths,
  FILE_MANAGER_LONG_PRESS_MS,
  FILE_MANAGER_LONG_PRESS_MOVE_PX,
  FILE_PROBLEM_MARK_I18N_KEYS,
  pointInHitRect,
  smallestContainingKey,
  visibleTreeRows,
  EXPLORER_SEARCH_MATCH_LIMIT,
  type ExplorerRow,
  type FileProblemMark,
  type FolderPresence,
} from "@upriv/shared";
import { useElapsed, useOperationLimit, useSearchCollapsedFolders } from "@upriv/shared/react";
import { Icon, type IconName } from "@/components/icons";
import { usePulseOpacity } from "@/hooks/usePulseOpacity";
import { noteIdleActivity } from "@/lib/idleActivity";
import {
  Button,
  Checkbox,
  DropdownMenu,
  ElapsedTime,
  IconButton,
  JobStopButton,
  type DropdownMenuItem,
  type DropdownPanelHandle,
} from "@/components/ui";
import { DeleteNowModal } from "@/components/DeleteNowModal";
import { useTranslation } from "@/i18n";
import { useTheme } from "@/theme";
import { colorAlpha, radii } from "@/theme/tokens";
import { useDoubleTap } from "../hooks/useDoubleTap";
import type { FileManagerApi } from "../hooks/useVaultFileManager";
import { measurePageRect, type PageRect } from "../lib/measurePageRect";
import { ExplorerActions, TOOL_BUTTON_SIZE } from "./ExplorerActions";
import { ExplorerSearch, ExplorerSearchToggle } from "./ExplorerSearch";
import { useExplorerSearchFocus } from "./useExplorerSearchFocus";

/** The name field open in a row of the explorer. */
export interface RenameFieldHandle {
  /** Leave the field: its name is saved, or dropped when it cannot be one. */
  finish: () => void;
}

interface FileTreePanelProps {
  fm: FileManagerApi;
  /** This vault's file manager is the one on screen, so Back is its own. */
  active: boolean;
  renameFieldRef: RefObject<RenameFieldHandle>;
}

/** Icon + "Explorer" hide the explorer; the icon alone (in the tab bar) shows it again. */
export function ExplorerToggle({ fm, showLabel }: { fm: FileManagerApi; showLabel: boolean }) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const collapsed = fm.workspace.explorerCollapsed;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t(
        collapsed ? "modal.file_manager.explorer.show" : "modal.file_manager.explorer.hide",
      )}
      accessibilityState={{ expanded: !collapsed }}
      hitSlop={6}
      onPress={() => fm.dispatch({ type: "set_explorer_collapsed", collapsed: !collapsed })}
      style={({ pressed }) => [
        styles.explorerToggle,
        showLabel ? styles.explorerToggleLabeled : styles.explorerToggleBare,
        { opacity: pressed ? 0.7 : 1 },
      ]}
    >
      <View style={styles.explorerToggleIcon}>
        <Icon name="sidebar" size={14} color={colors.onSurfaceVariant} />
      </View>
      {showLabel ? (
        <Text
          style={[styles.toolbarLabel, { color: colors.onSurfaceVariant }]}
          numberOfLines={1}
          ellipsizeMode="tail"
        >
          {t("modal.file_manager.explorer.title")}
        </Text>
      ) : null}
    </Pressable>
  );
}

/**
 * What every row may do. One object for the explorer's life, so a row draws
 * again only when its own marks change, not when the file manager does.
 */
interface FileTreeRowActions {
  activate: (path: string, isFolder: boolean) => void;
  commitRename: (path: string, name: string, thenWrite: boolean) => void;
  cancelRename: () => void;
  startRename: (path: string) => void;
  createFile: (parentPath: string) => void;
  createFolder: (parentPath: string) => void;
  openInSystemFileManager: (path: string) => void;
  saveFile: (path: string) => void;
  /** Save every unsaved file at or under `path`, as the workspace holds them now. */
  saveAllUnder: (path: string) => void;
  sendToFolder: (path: string) => void;
  removeFromFolder: (path: string) => void;
  requestDelete: (path: string) => void;
  /** Enter the selection mode with this row selected. */
  startSelecting: (path: string) => void;
  /** A tap on a row while selecting. */
  toggleSelected: (path: string) => void;
  /** A tap on a folder's chevron while selecting: it still opens and closes. */
  toggleFolder: (path: string) => void;
  showToast: (message: string) => void;
  /** Copy text out of the vault (`copyFromVault`); rejects when nothing was copied. */
  copyText: (text: string) => Promise<void>;
  /** A drag is running, so a touch on a row is not a tap. */
  isDragging: () => boolean;
}

const NO_DRAG = { paths: [], target: null } as const;
const SELECTION_ACTION_HIT_SLOP = { top: 4, bottom: 4, left: 0, right: 0 } as const;
const DEPTH_INDENT = 10;
const TWISTIE = 14;
const ROOT_DROP_KEY = "/";

const treeRowKey = (row: ExplorerRow) => (isTreeStatusRow(row) ? `status:${row.path}` : row.path);

function dropFolderForRow(path: string, folderPaths: Set<string>): string {
  return folderPaths.has(path) ? path : getParentPath(path);
}

/** Between the search button and the actions. */
const TOOLBAR_SEARCH_GAP = 8;
/** Toolbar content that fits the label icon, search, its gap, and all four actions on one row. */
const TOOLBAR_ONE_ROW_MIN_WIDTH = TOOL_BUTTON_SIZE * 6 + TOOLBAR_SEARCH_GAP;
const TOOLBAR_PADDING_X = 4;

export function FileTreePanel({ fm, active, renameFieldRef }: FileTreePanelProps) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const { workspace, selecting } = fm;
  // A tree that loads fast never flashes its skeleton.
  const treeLoading = useOperationLimit(fm.treeStatus === "loading");
  const refreshSpin = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (!fm.refreshing) {
      refreshSpin.stopAnimation();
      refreshSpin.setValue(0);
      return;
    }
    refreshSpin.setValue(0);
    const loop = Animated.loop(
      Animated.timing(refreshSpin, {
        toValue: 1,
        duration: 500,
        easing: Easing.linear,
        useNativeDriver: true,
      }),
    );
    loop.start();
    return () => {
      loop.stop();
      refreshSpin.setValue(0);
    };
  }, [fm.refreshing, refreshSpin]);
  const refreshRotate = refreshSpin.interpolate({
    inputRange: [0, 1],
    outputRange: ["0deg", "360deg"],
  });

  // Below the one-row width the actions get their own rows and spread across them.
  const [toolbarWrapped, setToolbarWrapped] = useState(false);
  const fmRef = useRef(fm);
  fmRef.current = fm;
  /** The row held, and what its drag moves: that row, or the whole group it is in. */
  const dragRef = useRef<{ source: string; paths: readonly string[] } | null>(null);
  /** Held here, not in the workspace: a drop target change draws the explorer, not the editor. */
  const [drag, setDrag] = useState<{ paths: readonly string[]; target: string | null }>(NO_DRAG);
  const toggleFolderRef = useRef<(path: string) => void>(() => undefined);
  const [rowActions] = useState<FileTreeRowActions>(() => ({
    activate: (path, isFolder) => {
      if (isImportWalkPlaceholderPath(path) || isImportQueueSlotPath(path)) return;
      if (isFolder) {
        toggleFolderRef.current(path);
        return;
      }
      fmRef.current.openFile(path);
    },
    commitRename: (path, name, thenWrite) => fmRef.current.commitRename(path, name, thenWrite),
    cancelRename: () => fmRef.current.dispatch({ type: "cancel_rename" }),
    startRename: (path) => fmRef.current.dispatch({ type: "start_rename", path }),
    createFile: (parentPath) => fmRef.current.createFile(parentPath),
    createFolder: (parentPath) => fmRef.current.createFolder(parentPath),
    openInSystemFileManager: (path) => {
      void fmRef.current.openInSystemFileManager(path);
    },
    saveFile: (path) => {
      void fmRef.current.saveFile(path);
    },
    saveAllUnder: (path) => {
      const fm = fmRef.current;
      void fm.saveFiles(dirtyPathsUnder(fm.workspace.dirtyPaths, [path]));
    },
    sendToFolder: (path) => {
      void fmRef.current.sendToFolder([path]);
    },
    removeFromFolder: (path) => {
      void fmRef.current.removeFromFolder([path]);
    },
    requestDelete: (path) => fmRef.current.requestDelete([path]),
    startSelecting: (path) => fmRef.current.startSelecting(path),
    toggleSelected: (path) => fmRef.current.dispatch({ type: "toggle_selected", path }),
    toggleFolder: (path) => toggleFolderRef.current(path),
    showToast: (message) => fmRef.current.showToast(message),
    copyText: (text) => fmRef.current.copyText(text),
    isDragging: () => dragRef.current !== null,
  }));

  const { explorerSearchOpen: searchOpen, explorerSearchQuery: search } = workspace;
  const problems = fm.explorerProblems.problems;
  // Showing only the files that cannot be read takes the place of a search.
  const problemsOnly = fm.explorerProblems.only && problems !== null;
  const searching = !problemsOnly && search.trim().length > 0;
  // Folders collapse for this search only; the saved ones stay as they are.
  const { collapsed: searchCollapsed, toggle: toggleSearchFolder } = useSearchCollapsedFolders(
    fm.vaultId,
    search,
  );
  toggleFolderRef.current = (path) => {
    if (searching) toggleSearchFolder(path);
    else fm.dispatch({ type: "toggle_folder", path });
  };
  const searchInputRef = useRef<TextInput>(null);
  useExplorerSearchFocus(fm.explorerSearch, searchOpen, searchInputRef);

  // A new file is named in its own row, so it stays in the results whatever its name.
  const searchTree = useMemo(() => {
    const answer = fm.searchResults.tree;
    const renaming = workspace.renamingPath;
    if (!answer || !renaming) return answer;
    return ensureNodeAtPath(answer, renaming, findNode(fm.displayTree, renaming)?.type ?? "file");
  }, [fm.displayTree, fm.searchResults.tree, workspace.renamingPath]);

  const entries = useMemo<ExplorerRow[]>(
    () =>
      problemsOnly && problems
        ? fileProblemRows(fm.displayTree.name, problems, workspace.expandedPaths)
        : searching
          ? searchTree
            ? searchResultRows(searchTree, {
                renamingPath: workspace.renamingPath,
                collapsed: searchCollapsed,
              })
            : []
          : visibleTreeRows(fm.displayTree, workspace.expandedPaths, fm.failedFolders),
    [
      fm.displayTree,
      fm.failedFolders,
      problems,
      problemsOnly,
      searchCollapsed,
      searchTree,
      searching,
      workspace.expandedPaths,
      workspace.renamingPath,
    ],
  );
  const searchWaiting = searching && !searchTree;

  const listRef = useRef<FlatList<ExplorerRow>>(null);
  /** Content offset and drag state while a finger is down, so a scroll is not a tap. */
  const listOffsetRef = useRef(0);
  const listScrollingRef = useRef(false);
  const onListScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    listOffsetRef.current = event.nativeEvent.contentOffset.y;
  }, []);
  const onListScrollStart = useCallback(() => {
    listScrollingRef.current = true;
  }, []);
  const onListScrollEnd = useCallback(() => {
    listScrollingRef.current = false;
  }, []);
  const onScrollToIndexFailed = useCallback(
    ({ index, averageItemLength }: { index: number; averageItemLength: number }) =>
      listRef.current?.scrollToOffset({ offset: index * averageItemLength }),
    [],
  );
  const entriesRef = useRef(entries);
  entriesRef.current = entries;

  /* Rename can start from a tab, where the row may be scrolled out of view. */
  useEffect(() => {
    const path = workspace.renamingPath;
    if (!path) return;
    const index = entriesRef.current.findIndex((entry) => entry.path === path);
    if (index >= 0) listRef.current?.scrollToIndex({ index, viewPosition: 0.5 });
  }, [workspace.renamingPath]);

  const dropViewsRef = useRef(new Map<string, View>());
  const dropRectsRef = useRef(new Map<string, PageRect>());
  const dropTargetRef = useRef<string | null>(null);
  const dragMovedRef = useRef(false);
  const folderPathsRef = useRef<Set<string>>(new Set());
  const selectableRef = useRef<ReadonlySet<string>>(new Set());

  const folderPaths = useMemo(
    () =>
      new Set(
        entries.filter((e) => !isTreeStatusRow(e) && e.node.type === "folder").map((e) => e.path),
      ),
    [entries],
  );
  folderPathsRef.current = folderPaths;

  // Each refresh starts empty: a row that left the list keeps no rect over one
  // now in its spot. Rows scrolled out of sight answer too, with a place outside
  // the list, so `hitDropFolder` first asks whether the finger is over the list.
  const refreshDropRects = useCallback(() => {
    dropRectsRef.current.clear();
    dropViewsRef.current.forEach((view, key) => {
      measurePageRect(view, (rect) => {
        dropRectsRef.current.set(key, rect);
      });
    });
  }, []);

  const registerDropTarget = useCallback((key: string, node: View | null) => {
    if (node) {
      dropViewsRef.current.set(key, node);
      measurePageRect(node, (rect) => {
        dropRectsRef.current.set(key, rect);
      });
      return;
    }
    dropViewsRef.current.delete(key);
    dropRectsRef.current.delete(key);
  }, []);

  const remeasureDropTarget = useCallback((key: string) => {
    const view = dropViewsRef.current.get(key);
    if (!view) return;
    measurePageRect(view, (rect) => {
      dropRectsRef.current.set(key, rect);
    });
  }, []);

  const isDragging = drag.paths.length > 0;
  useEffect(() => {
    if (!isDragging) return;
    refreshDropRects();
  }, [entries, isDragging, refreshDropRects]);

  const hitDropFolder = useCallback((pageX: number, pageY: number): string | null => {
    const dragged = dragRef.current?.paths;
    if (!dragged) return null;
    const rootRect = dropRectsRef.current.get(ROOT_DROP_KEY);
    if (!rootRect || !pointInHitRect(pageX, pageY, rootRect)) return null;

    const bestKey = smallestContainingKey(
      dropRectsRef.current.entries(),
      pageX,
      pageY,
      (key) => key === ROOT_DROP_KEY,
    );

    const folder = bestKey ? dropFolderForRow(bestKey, folderPathsRef.current) : ROOT_DROP_KEY;
    if (!folder || dragged.some((path) => isDescendantPath(path, folder))) return null;
    return folder;
  }, []);

  const clearDrag = useCallback(() => {
    dragRef.current = null;
    dropTargetRef.current = null;
    dragMovedRef.current = false;
    setDrag(NO_DRAG);
  }, []);

  const onDragStart = useCallback(
    (source: string) => {
      const paths = pathsActedOn(source, fmRef.current.workspace.selectedPaths);
      dragRef.current = { source, paths };
      dropTargetRef.current = null;
      dragMovedRef.current = false;
      setDrag({ paths, target: null });
      refreshDropRects();
    },
    [refreshDropRects],
  );

  const onDragMove = useCallback(
    (event: GestureResponderEvent) => {
      const dragged = dragRef.current;
      if (!dragged) return;
      dragMovedRef.current = true;
      const target = hitDropFolder(event.nativeEvent.pageX, event.nativeEvent.pageY);
      if (dropTargetRef.current !== target) {
        dropTargetRef.current = target;
        setDrag({ paths: dragged.paths, target });
      }
    },
    [hitDropFolder],
  );

  /**
   * The finger left the screen. Release and touch end both land here, whichever
   * comes first ends the drag. A long press that never moved is not a drop:
   * while selecting, it toggles its row as a tap does. Once its group moved,
   * the selection mode ends.
   */
  const onDragLift = useCallback(
    (event: GestureResponderEvent) => {
      const dragged = dragRef.current;
      if (!dragged) return;
      const { selecting, workspace, movePaths, stopSelecting, dispatch } = fmRef.current;
      if (dragMovedRef.current) {
        const { pageX, pageY } = event.nativeEvent;
        const target = dropTargetRef.current ?? hitDropFolder(pageX, pageY);
        const ofGroup = selecting && workspace.selectedPaths.includes(dragged.source);
        if (target) {
          void movePaths(dragged.paths, target).then((moved) => {
            if (moved && ofGroup) stopSelecting();
          });
        }
      } else if (selecting && selectableRef.current.has(dragged.source)) {
        dispatch({ type: "toggle_selected", path: dragged.source });
      }
      clearDrag();
    },
    [clearDrag, hitDropFolder],
  );

  /** A new touch during a drag means the last one's end never arrived. */
  const dropUnfinishedDrag = useCallback(() => {
    if (dragRef.current) clearDrag();
    return false;
  }, [clearDrag]);

  const captureDragMove = useCallback(() => dragRef.current !== null, []);

  const rootDropActive = drag.target === ROOT_DROP_KEY;
  const setRootDropRef = useCallback(
    (node: View | null) => {
      registerDropTarget(ROOT_DROP_KEY, node);
    },
    [registerDropTarget],
  );
  const onRootDropLayout = useCallback(() => {
    remeasureDropTarget(ROOT_DROP_KEY);
  }, [remeasureDropTarget]);
  const dropTargetPath = drag.target && drag.target !== ROOT_DROP_KEY ? drag.target : null;
  const dragged = useMemo(() => new Set(drag.paths), [drag.paths]);
  const dropZoneEndPath = useMemo(() => {
    if (!dropTargetPath) return null;
    let last: string | null = null;
    for (const entry of entries) {
      if (entry.path === dropTargetPath || isDescendantPath(dropTargetPath, entry.path)) {
        last = entry.path;
      }
    }
    return last;
  }, [dropTargetPath, entries]);

  const expanded = useMemo(() => new Set(workspace.expandedPaths), [workspace.expandedPaths]);
  const dirty = useMemo(() => new Set(workspace.dirtyPaths), [workspace.dirtyPaths]);
  const selected = useMemo(() => new Set(workspace.selectedPaths), [workspace.selectedPaths]);
  const { renamingPath, namingNewFile, sessionCreatedPaths, sessionModifiedPaths, dirtyPaths } =
    workspace;
  const { folderPresence, pendingImportPaths, processingImportPaths, osFolderAvailable } = fm;
  /** The rows a group can hold, in list order: select-all takes these. */
  const selectable = useMemo(
    () => selectableRowPaths(entries, pendingImportPaths),
    [entries, pendingImportPaths],
  );
  const selectableSet = useMemo(() => new Set(selectable), [selectable]);
  selectableRef.current = selectableSet;

  // Android Back leaves the selection mode before it closes anything else.
  useEffect(() => {
    if (!selecting || !active) return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      fmRef.current.stopSelecting();
      return true;
    });
    return () => sub.remove();
  }, [active, selecting]);

  // And a name being typed before that. A name whose row is not in the list
  // has no field to leave.
  const isRenaming = renamingPath !== null;
  useEffect(() => {
    if (!isRenaming || !active) return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      const field = renameFieldRef.current;
      field?.finish();
      return field !== null;
    });
    return () => sub.remove();
  }, [active, isRenaming, renameFieldRef]);

  // Stable while nothing a row shows changed, so typing does not draw the list.
  const renderItem = useCallback<ListRenderItem<ExplorerRow>>(
    ({ item }) => {
      if (isTreeStatusRow(item)) {
        return (
          <FolderStatusRow
            path={item.path}
            depth={item.depth}
            status={item.status}
            onRetry={fm.retryFolder}
          />
        );
      }
      const isFolder = item.node.type === "folder";
      const inDropZone = Boolean(
        dropTargetPath &&
        (item.path === dropTargetPath || isDescendantPath(dropTargetPath, item.path)),
      );
      const isWalkPlaceholder = isImportWalkPlaceholderPath(item.path);
      const isQueueSlot = isImportQueueSlotPath(item.path);

      return (
        <FileTreeRow
          path={item.path}
          name={item.node.name}
          isFolder={isFolder}
          isExpanded={
            isFolder && (searching ? !searchCollapsed.has(item.path) : expanded.has(item.path))
          }
          isSelected={selected.has(item.path)}
          selecting={selecting}
          selectable={selectableSet.has(item.path)}
          isDirty={!isFolder && dirty.has(item.path)}
          unsavedUnder={isFolder ? dirtyPathsUnder(dirtyPaths, [item.path]).length : 0}
          pathKind={sessionPathKind(
            { sessionCreatedPaths, sessionModifiedPaths, dirtyPaths },
            item.path,
          )}
          isRenaming={renamingPath === item.path}
          isNewFile={namingNewFile && renamingPath === item.path}
          isDragging={dragged.has(item.path)}
          inDropZone={inDropZone}
          dropZoneStart={inDropZone && item.path === dropTargetPath}
          dropZoneEnd={inDropZone && item.path === dropZoneEndPath}
          isPending={pendingImportPaths.has(item.path)}
          isWalkPlaceholder={isWalkPlaceholder}
          isQueueSlot={isQueueSlot}
          isProcessing={processingImportPaths.has(item.path) || isWalkPlaceholder || isQueueSlot}
          osFolderAvailable={osFolderAvailable}
          folderMark={folderPresence?.get(item.path) ?? null}
          problemMark={fileProblemMark(problems, item.path)}
          depth={item.depth}
          actions={rowActions}
          renameFieldRef={renameFieldRef}
          registerDropTarget={registerDropTarget}
          remeasureDropTarget={remeasureDropTarget}
          onDragStart={onDragStart}
          onDragCancel={clearDrag}
          listOffsetRef={listOffsetRef}
          listScrollingRef={listScrollingRef}
        />
      );
    },
    [
      clearDrag,
      dirty,
      dirtyPaths,
      dragged,
      dropTargetPath,
      dropZoneEndPath,
      expanded,
      fm.retryFolder,
      folderPresence,
      namingNewFile,
      onDragStart,
      osFolderAvailable,
      pendingImportPaths,
      problems,
      processingImportPaths,
      registerDropTarget,
      remeasureDropTarget,
      renameFieldRef,
      renamingPath,
      rowActions,
      searchCollapsed,
      searching,
      selectableSet,
      selected,
      selecting,
      sessionCreatedPaths,
      sessionModifiedPaths,
    ],
  );

  const paneStyle: ViewStyle = { flex: 1, minHeight: 0, minWidth: 0 };

  return (
    <View style={[styles.panel, paneStyle, { backgroundColor: colors.surfaceContainer }]}>
      {/*
        Search follows the label, apart from the actions. The label truncates
        first; once only its icon is left, the actions wrap by group (create,
        import), under the search field. The actions change place, never the
        field, so what is being typed keeps its focus.
      */}
      <View
        style={styles.toolbar}
        onLayout={(event) =>
          setToolbarWrapped(
            event.nativeEvent.layout.width - TOOLBAR_PADDING_X * 2 <
              TOOLBAR_ONE_ROW_MIN_WIDTH + (osFolderAvailable ? TOOL_BUTTON_SIZE : 0),
          )
        }
      >
        <ExplorerToggle fm={fm} showLabel />
        <View style={styles.toolbarSearch}>
          {osFolderAvailable ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("modal.file_manager.explorer.refresh")}
              hitSlop={8}
              onPress={() => void fm.refreshExplorer()}
              style={({ pressed }) => [styles.toolbarRefresh, { opacity: pressed ? 0.7 : 1 }]}
            >
              <Animated.View style={{ transform: [{ rotate: refreshRotate }] }}>
                <Icon name="refresh" size={14} color={colors.onSurfaceVariant} />
              </Animated.View>
            </Pressable>
          ) : null}
          <ExplorerSearchToggle
            open={searchOpen}
            atWork={!searchOpen && search.trim().length > 0}
            onToggle={fm.explorerSearch.toggle}
          />
        </View>
        {toolbarWrapped ? null : (
          <View style={styles.toolbarActions}>
            <ExplorerActions fm={fm} variant="toolbar" />
          </View>
        )}
        {searchOpen ? (
          <ExplorerSearch
            inputRef={searchInputRef}
            query={search}
            onQueryChange={(query) => fm.dispatch({ type: "set_explorer_search_query", query })}
          />
        ) : null}
        {toolbarWrapped ? (
          <View style={[styles.toolbarActions, styles.toolbarActionsWrapped]}>
            <ExplorerActions fm={fm} variant="toolbar" wrapped />
          </View>
        ) : null}
      </View>
      {folderPresence?.get("/") === "none" ? (
        <Text style={[styles.folderEmpty, { color: colors.onSurfaceVariant }]}>
          {t("modal.file_manager.explorer.folder_empty")}
        </Text>
      ) : null}
      <FileWorkBars fm={fm} />
      <FileProblemsBar fm={fm} />
      <UnclaimedFilesBar fm={fm} />
      {/*
        A long press on a row starts the drag; from then on this view owns the
        gesture, so a row drawing again or leaving the list cannot strand it.
      */}
      <View
        ref={setRootDropRef}
        onLayout={onRootDropLayout}
        collapsable={false}
        onStartShouldSetResponderCapture={dropUnfinishedDrag}
        onMoveShouldSetResponderCapture={captureDragMove}
        // `true` keeps the list's native scroll out of the gesture.
        onResponderGrant={() => true}
        onResponderMove={onDragMove}
        onResponderRelease={onDragLift}
        onResponderTerminationRequest={() => false}
        onResponderTerminate={clearDrag}
        onTouchEnd={onDragLift}
        onTouchCancel={clearDrag}
        style={[styles.listShell, rootDropActive ? { borderColor: colors.accent } : null]}
      >
        {fm.treeStatus === "loading" ? (
          treeLoading.visible ? (
            <FileTreeSkeleton label={t("modal.file_manager.explorer.loading")} />
          ) : null
        ) : fm.treeStatus === "error" ? (
          <View accessibilityRole="alert" style={styles.loadError}>
            <Text style={[styles.loadErrorText, { color: colors.onSurfaceVariant }]}>
              {t("modal.file_manager.explorer.load_failed")}
            </Text>
            <Button label={t("action.retry")} variant="ghost" size="sm" onPress={fm.retryTree} />
          </View>
        ) : (
          <FlatList
            ref={listRef}
            data={entries}
            onScrollToIndexFailed={onScrollToIndexFailed}
            extraData={renderItem}
            keyExtractor={treeRowKey}
            renderItem={renderItem}
            scrollEnabled={!isDragging}
            onScroll={onListScroll}
            onScrollBeginDrag={onListScrollStart}
            onScrollEndDrag={onListScrollEnd}
            onMomentumScrollEnd={onListScrollEnd}
            scrollEventThrottle={16}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="none"
            // A row Android takes out of the list as the keyboard shortens it would
            // lose its focus, and its name would be saved half typed.
            removeClippedSubviews={false}
            style={styles.list}
            contentContainerStyle={styles.listContent}
            ListEmptyComponent={
              searchWaiting ? (
                fm.searchResults.failed ? (
                  <View accessibilityRole="alert" style={styles.loadError}>
                    <Text style={[styles.loadErrorText, { color: colors.onSurfaceVariant }]}>
                      {t("modal.file_manager.explorer.search_failed")}
                    </Text>
                    <Button
                      label={t("action.retry")}
                      variant="ghost"
                      size="sm"
                      onPress={fm.searchResults.retry}
                    />
                  </View>
                ) : (
                  <SearchWaiting label={t("modal.file_manager.explorer.loading")} />
                )
              ) : searching ? (
                <Text
                  accessibilityLiveRegion="polite"
                  style={[styles.searchEmpty, { color: colors.onSurfaceVariant }]}
                >
                  {t("modal.file_manager.explorer.search_empty")}
                </Text>
              ) : null
            }
            ListFooterComponent={
              searching && fm.searchResults.truncated ? (
                <Text
                  accessibilityLiveRegion="polite"
                  style={[styles.searchEmpty, { color: colors.onSurfaceVariant }]}
                >
                  {t("modal.file_manager.explorer.search_truncated", {
                    count: String(EXPLORER_SEARCH_MATCH_LIMIT),
                  })}
                </Text>
              ) : null
            }
          />
        )}
      </View>
      {selecting ? <SelectionBar fm={fm} selectable={selectable} /> : null}
    </View>
  );
}

/**
 * The selection mode's bar at the foot of the explorer, so the rows above it
 * never move: a box that selects every row of the list, the count, what the
 * group can do, and the X that leaves it. One row, which wraps only where the
 * explorer is too narrow for it.
 */
function SelectionBar({ fm, selectable }: { fm: FileManagerApi; selectable: readonly string[] }) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const group = topMostPaths(fm.workspace.selectedPaths);
  const count = fm.workspace.selectedPaths.length;
  const all =
    selectable.length > 0 && selectable.every((path) => fm.workspace.selectedPaths.includes(path));
  const unsaved = dirtyPathsUnder(fm.workspace.dirtyPaths, group);
  const presences = group.map((path) => fm.folderPresence?.get(path));
  const sendable = presences.some((presence) => presence === "none" || presence === "some");
  const removable = presences.some((presence) => presence === "all" || presence === "some");
  return (
    <View
      accessibilityLabel={t("modal.file_manager.selection.label")}
      style={[styles.selectionBar, { borderTopColor: colors.outlineVariant }]}
    >
      <View style={styles.selectionCount}>
        <Checkbox
          checked={all}
          indeterminate={!all && count > 0}
          label={t("modal.file_manager.selection.select_all")}
          onChange={() =>
            all
              ? fm.stopSelecting()
              : selectable[0] !== undefined &&
                fm.dispatch({
                  type: "select_paths",
                  paths: [...selectable],
                  focus: fm.workspace.selectedPath ?? selectable[0],
                  additive: false,
                })
          }
        />
        <Text
          accessibilityLiveRegion="polite"
          style={[styles.selectionCountText, { color: colors.onSurface }]}
          numberOfLines={1}
        >
          {count === 1
            ? t("modal.file_manager.selection.count_one")
            : t("modal.file_manager.selection.count", { count: String(count) })}
        </Text>
      </View>
      <View style={styles.selectionActions}>
        {unsaved.length > 0 ? (
          <SelectionAction
            icon="save"
            label={t("modal.file_manager.context.save_all", { count: String(unsaved.length) })}
            onPress={() => void fm.saveFiles(unsaved)}
          />
        ) : null}
        {sendable ? (
          <SelectionAction
            icon="arrow-up"
            label={t("modal.file_manager.context.send_to_folder")}
            onPress={() => void fm.sendToFolder(group)}
          />
        ) : null}
        {removable ? (
          <SelectionAction
            icon="arrow-down"
            label={t("modal.file_manager.context.remove_from_folder")}
            onPress={() => void fm.removeFromFolder(group)}
          />
        ) : null}
        <SelectionAction
          icon="trash"
          tone="danger"
          label={t("modal.file_manager.context.delete_count", { count: String(group.length) })}
          onPress={() => fm.requestDelete(group)}
        />
        <SelectionAction
          icon="close"
          label={t("modal.file_manager.selection.close")}
          onPress={fm.stopSelecting}
        />
      </View>
    </View>
  );
}

/** An action on the group, with the icon its row menu gives it. */
function SelectionAction({
  icon,
  label,
  tone,
  onPress,
}: {
  icon: IconName;
  label: string;
  tone?: "danger";
  onPress: () => void;
}) {
  return (
    <IconButton
      icon={icon}
      label={label}
      size={16}
      tone={tone}
      onPress={onPress}
      // No slop to the sides, where the next action is.
      hitSlop={SELECTION_ACTION_HIT_SLOP}
      style={styles.selectionAction}
    />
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
  const { colors } = useTheme();
  const deleting = kind === "delete";
  const asked = useElapsed(deleting ? work.requestedAt : work.startedAt);
  const [confirmStopOpen, setConfirmStopOpen] = useState(false);

  useEffect(() => {
    if (work.stoppingSince !== null) setConfirmStopOpen(false);
  }, [work.stoppingSince]);

  if (!asked?.visible) return null;
  return (
    <>
      <View accessibilityLiveRegion="polite" style={styles.workBar}>
        <View style={styles.workLabel}>
          <Icon name={deleting ? "trash" : "arrow-up"} size={11} color={colors.onSurfaceVariant} />
          <Text numberOfLines={1} style={[styles.problemsText, { color: colors.onSurfaceVariant }]}>
            {t(deleting ? "modal.file_manager.deleting" : "modal.file_manager.importing")}
          </Text>
        </View>
        <View style={styles.workControls}>
          {work.startedAt === null ? (
            <Text style={[styles.workQueued, { color: colors.onSurfaceVariant }]}>
              {t("vault.status.queued")}
            </Text>
          ) : work.stoppingSince === null ? (
            <ElapsedTime startedAt={work.startedAt} layout="inline" />
          ) : null}
          <JobStopButton
            stoppingSince={work.stoppingSince}
            stoppable={!deleting || work.stoppable}
            onStop={deleting ? () => setConfirmStopOpen(true) : onStop}
            size="sm"
          />
        </View>
      </View>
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

/**
 * Says how many files cannot be read, and shows only them in the explorer or
 * every file again.
 */
function FileProblemsBar({ fm }: { fm: FileManagerApi }) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const { problems, only, show } = fm.explorerProblems;
  if (!problems) return null;
  const count = problems.files.size;
  return (
    <View accessibilityLiveRegion="polite" style={styles.problemsBar}>
      <Icon name="warning" size={11} color={colors.vaultStatusRecovery} />
      <Text style={[styles.problemsText, { color: colors.onSurfaceVariant }]}>
        {t(
          only
            ? "modal.file_manager.explorer.problems_shown"
            : "modal.file_manager.explorer.problems_found",
          { count },
        )}
      </Text>
      <Button
        label={t(
          only
            ? "modal.file_manager.explorer.problems_show_all"
            : "modal.file_manager.explorer.problems_show",
        )}
        variant="ghost"
        size="sm"
        onPress={() => show(!only)}
      />
    </View>
  );
}

/** Data the vault found unclaimed, and the way to the window that reviews it. */
function UnclaimedFilesBar({ fm }: { fm: FileManagerApi }) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const { summary, show } = fm.unclaimed;
  if (!summary) return null;
  return (
    <View accessibilityLiveRegion="polite" style={styles.problemsBar}>
      <Icon name="archive" size={11} color={colors.onSurfaceVariant} />
      <Text style={[styles.problemsText, { color: colors.onSurfaceVariant }]}>
        {summary.files.length > 0
          ? t("modal.file_manager.unclaimed.bar_files", { count: summary.files.length })
          : t("modal.file_manager.unclaimed.bar_pieces", {
              size: formatBytes(summary.pieceBytes),
            })}
      </Text>
      <Button
        label={t("modal.file_manager.unclaimed.review")}
        variant="ghost"
        size="sm"
        onPress={() => show(true)}
      />
    </View>
  );
}

const TREE_SKELETON_ROWS = [
  { depth: 0, width: 96 },
  { depth: 0, width: 128 },
  { depth: 1, width: 80 },
  { depth: 1, width: 112 },
  { depth: 0, width: 64 },
  { depth: 0, width: 96 },
] as const;

/** A search on its way to core: the loading skeleton, once it takes longer than a moment. */
function SearchWaiting({ label }: { label: string }) {
  const { visible } = useOperationLimit(true);
  return visible ? <FileTreeSkeleton label={label} /> : null;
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
  const { colors } = useTheme();
  const pulse = usePulseOpacity();
  if (status === "loading") {
    const fill = { backgroundColor: colorAlpha(colors.onSurfaceVariant, 0.2) };
    return (
      <Animated.View
        accessible
        accessibilityRole="progressbar"
        accessibilityLabel={t("modal.file_manager.explorer.loading")}
        accessibilityState={{ busy: true }}
        style={[styles.row, { paddingLeft: depth * DEPTH_INDENT + 2, opacity: pulse }]}
      >
        <View style={{ width: TWISTIE }} />
        <View style={[styles.skeletonIcon, fill]} />
        <View style={[styles.skeletonBar, fill, { width: 96 }]} />
      </Animated.View>
    );
  }
  return (
    <View
      accessibilityRole="alert"
      style={[styles.folderStatus, { paddingLeft: depth * DEPTH_INDENT + TWISTIE + 18 }]}
    >
      <Text numberOfLines={1} style={[styles.folderStatusText, { color: colors.onSurfaceVariant }]}>
        {t("modal.file_manager.explorer.folder_load_failed")}
      </Text>
      <Button label={t("action.retry")} variant="ghost" size="sm" onPress={() => onRetry(path)} />
    </View>
  );
}

function FileTreeSkeleton({ label }: { label: string }) {
  const { colors } = useTheme();
  const pulse = usePulseOpacity();
  const fill = { backgroundColor: colorAlpha(colors.onSurfaceVariant, 0.2) };
  return (
    <Animated.View
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={label}
      accessibilityState={{ busy: true }}
      style={{ opacity: pulse }}
    >
      {TREE_SKELETON_ROWS.map((row, index) => (
        <View key={index} style={[styles.row, { paddingLeft: row.depth * DEPTH_INDENT + 2 }]}>
          <View style={{ width: TWISTIE }} />
          <View style={[styles.skeletonIcon, fill]} />
          <View style={[styles.skeletonBar, fill, { width: row.width }]} />
        </View>
      ))}
    </Animated.View>
  );
}

interface FileTreeRowProps {
  path: string;
  name: string;
  isFolder: boolean;
  isExpanded: boolean;
  isSelected: boolean;
  /** The selection mode is on: the row shows a checkbox and a tap toggles it. */
  selecting: boolean;
  /** A group can hold it: a file or folder, not a placeholder or an import on its way. */
  selectable: boolean;
  isDirty: boolean;
  /** A folder's unsaved files, at any depth: its menu's Save all. */
  unsavedUnder: number;
  pathKind: ReturnType<typeof sessionPathKind>;
  isRenaming: boolean;
  /** The row takes the first name of a file just created. */
  isNewFile: boolean;
  isDragging: boolean;
  inDropZone: boolean;
  dropZoneStart: boolean;
  dropZoneEnd: boolean;
  isPending: boolean;
  isWalkPlaceholder: boolean;
  isQueueSlot: boolean;
  isProcessing: boolean;
  osFolderAvailable: boolean;
  /** How much of this entry is in a chosen-files vault's folder. */
  folderMark: FolderPresence | null;
  /** A file that cannot be read in full, or a folder above one. */
  problemMark: FileProblemMark | null;
  depth: number;
  actions: FileTreeRowActions;
  renameFieldRef: RefObject<RenameFieldHandle>;
  registerDropTarget: (path: string, node: View | null) => void;
  remeasureDropTarget: (path: string) => void;
  onDragStart: (path: string) => void;
  onDragCancel: () => void;
  listOffsetRef: MutableRefObject<number>;
  listScrollingRef: MutableRefObject<boolean>;
}

const FileTreeRow = memo(function FileTreeRow({
  path,
  name,
  isFolder,
  isExpanded,
  isSelected,
  selecting,
  selectable,
  isDirty,
  unsavedUnder,
  pathKind,
  isRenaming,
  isNewFile,
  isDragging,
  inDropZone,
  dropZoneStart,
  dropZoneEnd,
  isPending,
  isWalkPlaceholder,
  isQueueSlot,
  isProcessing,
  osFolderAvailable,
  folderMark,
  problemMark,
  depth,
  actions,
  renameFieldRef,
  registerDropTarget,
  remeasureDropTarget,
  onDragStart,
  onDragCancel,
  listOffsetRef,
  listScrollingRef,
}: FileTreeRowProps) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const [renameValue, setRenameValue] = useState(name);
  const [selection, setSelection] = useState<{ start: number; end: number } | undefined>();
  const typedName = isNewFile ? newFileName(renameValue) : renameValue;
  const renameError = isRenaming ? liveFileNameError(typedName) : null;
  const parentForCreate = isFolder ? path : getParentPath(path);
  const onActivate = () => {
    if (isRenaming || actions.isDragging()) return;
    actions.activate(path, isFolder);
  };
  const onCancelRename = actions.cancelRename;
  const finishRename = () => {
    if (renameError) onCancelRename();
    else actions.commitRename(path, typedName, false);
  };
  useImperativeHandle(isRenaming ? renameFieldRef : null, () => ({ finish: finishRename }));

  const setDropRef = useCallback(
    (node: View | null) => {
      registerDropTarget(path, node);
    },
    [path, registerDropTarget],
  );
  const onDropLayout = useCallback(() => {
    remeasureDropTarget(path);
  }, [path, remeasureDropTarget]);

  const armedRef = useRef(false);
  const movedRef = useRef(false);
  const offsetAtTouchRef = useRef(0);
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const menuRef = useRef<DropdownPanelHandle>(null);
  const isDoubleTap = useDoubleTap();
  /** The touch began on the chevron, which keeps opening the folder while selecting. */
  const chevronTouchRef = useRef(false);
  const callbacksRef = useRef({
    path,
    isRenaming,
    onActivate,
    onDragStart,
    onDragCancel,
    selecting,
  });
  callbacksRef.current = { path, isRenaming, onActivate, onDragStart, onDragCancel, selecting };

  const clearLongPressTimer = useCallback(() => {
    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      clearLongPressTimer();
      // Its own touch end will not arrive, so that touch cannot finish a held press.
      if (armedRef.current) callbacksRef.current.onDragCancel();
      armedRef.current = false;
    };
  }, [clearLongPressTimer]);

  useEffect(() => {
    if (isRenaming) {
      setRenameValue(name);
      setSelection(renameSelection(name, isNewFile));
      clearLongPressTimer();
      armedRef.current = false;
    } else {
      setSelection(undefined);
    }
  }, [isNewFile, isRenaming, name, clearLongPressTimer]);

  const onTouchStart = (event: GestureResponderEvent) => {
    if (callbacksRef.current.isRenaming || actions.isDragging() || isPending || isQueueSlot) return;
    const { pageX, pageY } = event.nativeEvent;
    touchStartRef.current = { x: pageX, y: pageY };
    offsetAtTouchRef.current = listOffsetRef.current;
    armedRef.current = false;
    movedRef.current = false;
    clearLongPressTimer();
    longPressTimerRef.current = setTimeout(() => {
      // The chevron is a button of its own while selecting.
      if (chevronTouchRef.current) return;
      armedRef.current = true;
      callbacksRef.current.onDragStart(callbacksRef.current.path);
    }, FILE_MANAGER_LONG_PRESS_MS);
  };

  const onTouchMove = (event: GestureResponderEvent) => {
    if (armedRef.current) return;
    const start = touchStartRef.current;
    if (!start) return;
    const { pageX, pageY } = event.nativeEvent;
    if (
      Math.abs(pageX - start.x) > FILE_MANAGER_LONG_PRESS_MOVE_PX ||
      Math.abs(pageY - start.y) > FILE_MANAGER_LONG_PRESS_MOVE_PX
    ) {
      movedRef.current = true;
      clearLongPressTimer();
    }
  };

  const finishTouch = (cancelled: boolean, pageX: number | null, pageY: number | null) => {
    const wasArmed = armedRef.current;
    const onChevron = chevronTouchRef.current;
    chevronTouchRef.current = false;
    const start = touchStartRef.current;
    let wasMoved = movedRef.current;
    if (
      start &&
      pageX != null &&
      pageY != null &&
      (Math.abs(pageX - start.x) > FILE_MANAGER_LONG_PRESS_MOVE_PX ||
        Math.abs(pageY - start.y) > FILE_MANAGER_LONG_PRESS_MOVE_PX)
    ) {
      wasMoved = true;
    }
    if (Math.abs(listOffsetRef.current - offsetAtTouchRef.current) > 1) {
      wasMoved = true;
    }
    clearLongPressTimer();
    touchStartRef.current = null;
    movedRef.current = false;
    armedRef.current = false;

    // The press became a drag, and the explorer ends that.
    if (wasArmed) return;

    // A scroll steals the touch. That cancel is not a tap, so the file stays closed.
    if (
      cancelled ||
      wasMoved ||
      listScrollingRef.current ||
      callbacksRef.current.isRenaming ||
      actions.isDragging()
    ) {
      return;
    }
    if (callbacksRef.current.selecting) {
      if (!onChevron && selectable) actions.toggleSelected(callbacksRef.current.path);
      return;
    }
    if (start && isDoubleTap()) {
      menuRef.current?.open({ pageX: start.x, pageY: start.y });
      return;
    }
    callbacksRef.current.onActivate();
  };

  const copyPath = () => {
    actions.copyText(path).then(
      () => actions.showToast(t("modal.file_manager.toast.copied")),
      () => actions.showToast(t("modal.file_manager.toast.copy_failed")),
    );
  };

  // No “open in terminal” on mobile — desktop-only (SDD §9.5).
  const menuItems = (): DropdownMenuItem[] => {
    const items: DropdownMenuItem[] = [];
    if (isDirty) {
      items.push({
        id: "save",
        icon: "save",
        label: t("modal.file_manager.context.save"),
        onSelect: () => actions.saveFile(path),
      });
    }
    if (unsavedUnder > 0) {
      items.push({
        id: "save-all",
        icon: "save",
        label: t("modal.file_manager.context.save_all", { count: String(unsavedUnder) }),
        onSelect: () => actions.saveAllUnder(path),
      });
    }
    if (isFolder) {
      items.push(
        {
          id: "new-file",
          icon: "file",
          label: t("modal.file_manager.context.new_file"),
          onSelect: () => actions.createFile(parentForCreate),
        },
        {
          id: "new-folder",
          icon: "folder",
          label: t("modal.file_manager.context.new_folder"),
          onSelect: () => actions.createFolder(parentForCreate),
        },
      );
    }
    items.push(
      {
        id: "rename",
        icon: "pencil",
        label: t("modal.file_manager.context.rename"),
        onSelect: () => actions.startRename(path),
      },
      {
        id: "copy",
        icon: "copy",
        label: t("modal.file_manager.context.copy_path"),
        more: true,
        onSelect: copyPath,
      },
    );
    if (folderMark === "none" || folderMark === "some") {
      items.push({
        id: "send-to-folder",
        icon: "arrow-up",
        label: t("modal.file_manager.context.send_to_folder"),
        onSelect: () => actions.sendToFolder(path),
      });
    }
    if (folderMark === "all" || folderMark === "some") {
      items.push({
        id: "remove-from-folder",
        icon: "arrow-down",
        label: t("modal.file_manager.context.remove_from_folder"),
        onSelect: () => actions.removeFromFolder(path),
      });
    }
    if (osFolderAvailable && folderMark !== "none") {
      items.push({
        id: "open-system",
        icon: "file-manager",
        label: t("modal.file_manager.context.show_in_unlocked_folder"),
        onSelect: () => actions.openInSystemFileManager(path),
      });
    }
    if (selectable) {
      items.push({
        id: "select",
        icon: "list-rows",
        label: t("modal.file_manager.context.select"),
        onSelect: () => actions.startSelecting(path),
      });
    }
    items.push({
      id: "delete",
      icon: "trash",
      label: t("modal.file_manager.context.delete"),
      danger: true,
      more: true,
      onSelect: () => actions.requestDelete(path),
    });
    return items;
  };

  const iconColor =
    pathKind === "created"
      ? colors.vaultStatusOpen
      : pathKind === "modified"
        ? colors.accent
        : colors.onSurfaceVariant;
  const selectedBg = colorAlpha(colors.onSurface, 0.06);

  return (
    <View
      ref={setDropRef}
      onLayout={onDropLayout}
      collapsable={false}
      style={[
        styles.row,
        {
          paddingLeft: depth * DEPTH_INDENT + 2,
          backgroundColor: isSelected ? selectedBg : "transparent",
          opacity: isDragging ? 0.5 : isProcessing ? 0.75 : isPending ? 0.45 : 1,
        },
      ]}
    >
      {inDropZone ? (
        <View
          pointerEvents="none"
          style={[
            styles.dropOverlay,
            {
              borderColor: colors.accent,
              borderTopWidth: dropZoneStart ? 1 : 0,
              borderBottomWidth: dropZoneEnd ? 1 : 0,
            },
          ]}
        />
      ) : null}
      <View
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={(event) => finishTouch(false, event.nativeEvent.pageX, event.nativeEvent.pageY)}
        onTouchCancel={() => finishTouch(true, null, null)}
        style={styles.rowMain}
        accessibilityRole="button"
        accessibilityState={isFolder ? { expanded: isExpanded } : undefined}
        accessibilityLabel={path}
      >
        {selecting ? (
          <Checkbox checked={isSelected} disabled={!selectable} interactive={false} label={name} />
        ) : null}
        {isFolder && selecting ? (
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: isExpanded }}
            hitSlop={8}
            onPressIn={() => {
              chevronTouchRef.current = true;
            }}
            onPress={() => actions.toggleFolder(path)}
            style={{ transform: [{ rotate: isExpanded ? "0deg" : "-90deg" }], width: TWISTIE }}
          >
            <Icon name="chevron-down" size={13} color={colors.onSurfaceVariant} />
          </Pressable>
        ) : isFolder ? (
          <View style={{ transform: [{ rotate: isExpanded ? "0deg" : "-90deg" }], width: TWISTIE }}>
            <Icon name="chevron-down" size={13} color={colors.onSurfaceVariant} />
          </View>
        ) : (
          <View style={{ width: TWISTIE }} />
        )}
        <Icon name={isFolder ? "folder" : "file"} size={14} color={iconColor} />
        {isRenaming ? (
          <View style={styles.renameWrap}>
            <AppTextInput
              autoFocus
              value={renameValue}
              maxLength={LOGICAL_FILE_NAME_MAX_BYTES}
              onChangeText={(text) => {
                noteIdleActivity();
                setRenameValue(text);
              }}
              selection={selection}
              onSelectionChange={(event) => setSelection(event.nativeEvent.selection)}
              onFocus={() => setSelection(renameSelection(renameValue || name, isNewFile))}
              onBlur={finishRename}
              onSubmitEditing={() => {
                if (renameError) return;
                actions.commitRename(path, typedName, isNewFile);
              }}
              // The keyboard stays up for the text that comes next.
              blurOnSubmit={!isNewFile}
              autoCorrect={false}
              spellCheck={false}
              // A touch anywhere else in the file manager leaves the field.
              onTouchStart={(event) => event.stopPropagation()}
              onKeyPress={({ nativeEvent }) => {
                if (nativeEvent.key === "Escape") onCancelRename();
              }}
              style={[
                styles.renameInput,
                {
                  color: colors.onSurface,
                  backgroundColor: colors.surfaceContainerHighest,
                  borderColor: colors.accent,
                },
              ]}
            />
            {renameError ? (
              <Text style={[styles.renameError, { color: colors.onErrorContainer }]}>
                {t(fileNameErrorI18nKey(renameError))}
              </Text>
            ) : null}
          </View>
        ) : (
          <View style={styles.nameRow}>
            {isQueueSlot ? (
              <Text
                style={[styles.rowName, { color: colors.onSurfaceVariant, fontStyle: "italic" }]}
                numberOfLines={1}
              >
                {t("modal.file_manager.import.folder_pending")}
              </Text>
            ) : isWalkPlaceholder ? (
              <View
                style={[
                  styles.skeletonBar,
                  { backgroundColor: colorAlpha(colors.onSurfaceVariant, 0.2) },
                ]}
              />
            ) : (
              <Text
                style={[
                  styles.rowName,
                  { color: isSelected ? colors.onSurface : colors.onSurfaceVariant },
                ]}
                numberOfLines={1}
              >
                {name}
              </Text>
            )}
            {isDirty ? (
              <View style={[styles.dirtyDot, { backgroundColor: colors.onSurface }]} />
            ) : null}
            {problemMark ? (
              <View
                accessibilityRole="image"
                accessibilityLabel={t(FILE_PROBLEM_MARK_I18N_KEYS[problemMark])}
                style={problemMark === "inside" ? styles.problemMarkInside : null}
              >
                <Icon name="warning" size={11} color={colors.vaultStatusRecovery} />
              </View>
            ) : null}
            {folderMark === "all" || folderMark === "some" ? (
              <View
                accessibilityRole="image"
                accessibilityLabel={t(
                  folderMark === "some"
                    ? "modal.file_manager.explorer.partly_in_folder"
                    : "modal.file_manager.explorer.in_folder",
                )}
                style={folderMark === "some" ? styles.folderMarkPartial : null}
              >
                <Icon name="plaintext" size={11} color={colors.onSurfaceVariant} />
              </View>
            ) : null}
          </View>
        )}
      </View>
      {!isRenaming && !isPending && !isQueueSlot && !selecting ? (
        <DropdownMenu
          ref={menuRef}
          label={name}
          align="right"
          minWidth={200}
          maxWidth={240}
          trigger={
            <IconButton
              label={t("app.menu.more")}
              icon="more-horizontal"
              size={14}
              tone="muted"
              style={styles.rowMoreBtn}
            />
          }
          items={menuItems()}
        />
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  panel: { minHeight: 0, minWidth: 0, overflow: "hidden" },
  selectionBar: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    columnGap: 6,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  selectionCount: { flexGrow: 1, flexDirection: "row", alignItems: "center", gap: 6 },
  selectionCountText: { flexShrink: 1, fontSize: 12, fontWeight: "600" },
  selectionActions: { flexDirection: "row", alignItems: "center", marginLeft: "auto" },
  selectionAction: { width: 34, height: 32, minWidth: 34, minHeight: 32, padding: 0 },
  toolbar: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    rowGap: 2,
    paddingHorizontal: TOOLBAR_PADDING_X,
    paddingTop: 4,
    paddingBottom: 2,
    flexShrink: 0,
  },
  explorerToggle: {
    flexDirection: "row",
    alignItems: "center",
    height: 24,
    borderRadius: 4,
  },
  explorerToggleLabeled: {
    // Wrapping is decided on the icon-only basis, so the label truncates away entirely before the actions wrap.
    flexBasis: TOOL_BUTTON_SIZE,
    flexGrow: 1,
    flexShrink: 1,
    minWidth: TOOL_BUTTON_SIZE,
  },
  explorerToggleBare: {
    width: 32,
    height: "100%",
    justifyContent: "center",
    borderRadius: 0,
    flexShrink: 0,
  },
  explorerToggleIcon: {
    width: TOOL_BUTTON_SIZE,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  toolbarLabel: {
    flexShrink: 1,
    fontSize: 10,
    fontWeight: "500",
    fontFamily: "monospace",
    textTransform: "uppercase",
    letterSpacing: 1.6,
    includeFontPadding: false,
  },
  toolbarActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "flex-end",
    flexShrink: 0,
    marginLeft: "auto",
    maxWidth: "100%",
  },
  toolbarActionsWrapped: { flexGrow: 1 },
  toolbarSearch: {
    flexDirection: "row",
    alignItems: "center",
    flexShrink: 0,
    marginRight: TOOLBAR_SEARCH_GAP,
  },
  toolbarRefresh: {
    width: TOOL_BUTTON_SIZE,
    height: TOOL_BUTTON_SIZE,
    borderRadius: radii.sm,
    alignItems: "center",
    justifyContent: "center",
  },
  listShell: { flex: 1, minHeight: 0, borderWidth: 1, borderColor: "transparent" },
  list: { flex: 1, minHeight: 0 },
  listContent: { paddingBottom: 4, paddingTop: 0, flexGrow: 1 },
  row: {
    position: "relative",
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
    minHeight: 26,
    paddingVertical: 3,
    paddingRight: 4,
  },
  dropOverlay: {
    ...StyleSheet.absoluteFillObject,
    borderLeftWidth: 1,
    borderRightWidth: 1,
  },
  rowMain: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
  },
  rowName: {
    flexShrink: 1,
    minWidth: 0,
    fontSize: 12,
    lineHeight: 16,
    includeFontPadding: false,
  },
  nameRow: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  skeletonBar: { height: 10, width: 96, borderRadius: 4 },
  skeletonIcon: { width: 14, height: 14, borderRadius: 3 },
  loadError: { alignItems: "flex-start", gap: 8, paddingHorizontal: 12, paddingVertical: 8 },
  loadErrorText: { fontSize: 12, lineHeight: 16 },
  renameWrap: { flex: 1, minWidth: 0 },
  renameError: { marginTop: 2, fontSize: 10, lineHeight: 13 },
  dirtyDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    flexShrink: 0,
  },
  folderMarkPartial: { opacity: 0.5 },
  problemMarkInside: { opacity: 0.6 },
  problemsBar: {
    flexShrink: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 8,
    paddingBottom: 4,
  },
  problemsText: { flex: 1, minWidth: 0, fontSize: 11, lineHeight: 14 },
  workBar: {
    flexShrink: 0,
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    columnGap: 6,
    rowGap: 4,
    paddingHorizontal: 8,
    paddingBottom: 4,
  },
  workLabel: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 120,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  workControls: {
    marginLeft: "auto",
    flexShrink: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  workQueued: { flexShrink: 0, fontSize: 11, lineHeight: 14 },
  folderEmpty: {
    flexShrink: 0,
    paddingHorizontal: 8,
    paddingBottom: 4,
    fontSize: 11,
    lineHeight: 14,
  },
  searchEmpty: { paddingHorizontal: 12, paddingVertical: 8, fontSize: 12, lineHeight: 16 },
  folderStatus: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    minHeight: 26,
    paddingVertical: 3,
  },
  folderStatusText: { flexShrink: 1, fontSize: 12, lineHeight: 16 },
  rowMoreBtn: { width: 24, height: 24, minWidth: 24, minHeight: 24, padding: 0, flexShrink: 0 },
  renameInput: {
    minWidth: 0,
    borderWidth: 1,
    borderRadius: radii.sm,
    paddingHorizontal: 6,
    paddingVertical: 2,
    fontSize: 12,
  },
});
