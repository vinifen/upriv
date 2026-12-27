import { useVaultLinks } from "@upriv/shared/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppState, Platform } from "react-native";
import { nativeProcessorCount } from "upriv-core";
import {
  applyFolderListings,
  editorFileProblem,
  fileBaseName,
  fileNameErrorI18nKey,
  treeMarkBehindRead,
  VAULT_ERROR_CODES,
  findNode,
  formatImportOutcomeToast,
  formatStoppedImportToast,
  importToastMs,
  leftOutReport,
  importLogicalFiles,
  phoneImportsAtOnce,
  filesTooLarge,
  importBlockedList,
  importSpaceShortText,
  sourceFolderOf,
  withTooLarge,
  getParentPath,
  isInternalVaultPath,
  isInternalVaultFileName,
  resolveUnsavedPrompt,
  validateFileName,
  persistLogicalFileName,
  attachImportedPath,
  newJobId,
  dropResolvedPending,
  dropSessionPending,
  foldersToExpandForImportBatch,
  importPlanFolders,
  applyImportFrame,
  unresolvedPathsForImports,
  hasUnsavedWorkspaceChanges,
  saveDraft,
  type DraftSaver,
  IMPORT_EXPLORER_SKELETON_ROWS,
  isImportQueueSlotPath,
  isImportWalkPlaceholderPath,
  mergePendingIntoTree,
  pendingEntriesForExplorer,
  planPendingImport,
  createImportProgress,
  replaceSessionPending,
  walkPlaceholderEntries,
  yieldToPaint,
  dropActiveImportWritesForSession,
  dropActiveImportWritesUnder,
  dropPendingUnder,
  removeNodes,
  activeImportWriteForPath,
  topMostPaths,
  type ActiveImportWrite,
  type DeleteMode,
  type FileDeleteTarget,
  type FileManagerEntry,
  type FileTreeNode,
  type FileNameErrorCode,
  type FileProblem,
  type ImportBlockedReport,
  type JobStopBy,
  type PendingImportEntry,
  type VaultWorkspaceAction,
} from "@upriv/shared";
import {
  useChangedFileQuestion,
  useExplorerProblems,
  useExplorerSearch,
  useFileDeleteJobs,
  useFolderFallback,
  useMediaPositions,
  useOpenTabContents,
  useOsFolderReady,
  useOsFolderSync,
  useToast,
  useTreeFolderPresence,
  useVaultFileTree,
  useVaultUnclaimed,
  useExplorerSearchResults,
} from "@upriv/shared/react";
import { nativePickedTrees } from "@/platform/native/pickedTrees";
import { useJobService, useVaultFileSystemService, useVaultService } from "@/platform/services";
import { rpcImportContentUri } from "@/lib/rpc";
import { useTranslation } from "@/i18n";
import { useFileManager } from "../FileManagerContext";
import { mobileErrorI18nKey } from "@/lib/errorMessages";
import { revealInOsFileManager } from "@/lib/revealInFileManager";
import {
  finishMobileImportSession,
  FolderPickerUnavailableError,
  listGrantedImportFolder,
  type ListedImportFolder,
  nativeOsPathFromImportUri,
  pickedFolderAnswers,
  pickImportFolderGrant,
  uriByteSource,
  type MobileImportFile,
} from "../lib/osFileImport";
import { copyFromVault } from "../lib/vaultClipboard";

type MobileImportOptions = {
  /** The picked folder the files came from, let go once the import ends. */
  folder: ListedImportFolder;
  /** Rows are already on screen for this session. This call finishes it. */
  sessionId: number;
};

interface UseVaultFileManagerOptions {
  entry: FileManagerEntry;
  /** True while this vault's file manager is shown on screen. */
  active?: boolean;
  /** The vault's Overwriting setting, which its delete questions name. */
  overwrite: DeleteMode;
  dispatch: (action: VaultWorkspaceAction) => void;
  onDismissConfirmed?: () => void;
}

export function useVaultFileManager({
  entry,
  active = true,
  overwrite,
  dispatch,
  onDismissConfirmed,
}: UseVaultFileManagerOptions) {
  const { t } = useTranslation();
  const fs = useVaultFileSystemService();
  const vaultService = useVaultService();
  const jobs = useJobService();
  const { getEntry, setImportInFlight, handleImportCancel, handleRefresh, handleLayoutFlush } =
    useFileManager();
  const vaultId = entry.vaultId;
  const workspace = entry.workspace;
  const {
    tree,
    setTree,
    status: treeStatus,
    retry: retryTree,
    failedFolders,
    retryFolder,
    reload: relistTree,
    problemCount,
  } = useVaultFileTree(fs, vaultId, workspace.treeRevision, workspace.expandedPaths);
  const searchResults = useExplorerSearchResults(
    fs,
    vaultId,
    workspace.explorerSearchQuery,
    workspace.treeRevision,
  );
  const treeRef = useRef(tree);
  treeRef.current = tree;
  const workspaceRef = useRef(workspace);
  workspaceRef.current = workspace;
  // Overlapping drops share one clock and one Stop until the last session settles.
  const [importWork, setImportWork] = useState<{
    startedAt: number;
    stoppingSince: number | null;
  } | null>(null);
  const importBusy = importWork !== null;
  const importSessionSeqRef = useRef(0);
  const importInFlightRef = useRef(new Set<number>());
  const importAbortRef = useRef(new AbortController());
  const importPeekRef = useRef<string | null>(null);
  const [pendingImports, setPendingImports] = useState<PendingImportEntry[]>([]);
  const [activeImportWrites, setActiveImportWrites] = useState<ActiveImportWrite[]>([]);
  const unresolvedImportPaths = useMemo(
    () => unresolvedPathsForImports(pendingImports),
    [pendingImports],
  );
  const processingPathSet = useMemo(
    () => new Set(activeImportWrites.map((write) => write.path)),
    [activeImportWrites],
  );
  /** When the file open in the editor started to be written; `null` while it waits. */
  const editorImportStartedAt =
    activeImportWriteForPath(activeImportWrites, workspace.activeTabPath)?.startedAt ?? null;
  /** Core jobs of the files being written now, so Stop reaches them too. */
  const importJobsRef = useRef(new Set<string>());
  /** Write one file under its own core job, which Stop can cancel. */
  const withImportJob = useCallback(async <T>(write: (job: string) => Promise<T>) => {
    const job = newJobId();
    importJobsRef.current.add(job);
    try {
      return await write(job);
    } finally {
      importJobsRef.current.delete(job);
    }
  }, []);
  const displayTree = useMemo(
    () => mergePendingIntoTree(tree, pendingEntriesForExplorer(pendingImports, processingPathSet)),
    [pendingImports, processingPathSet, tree],
  );
  const displayTreeRef = useRef(displayTree);
  displayTreeRef.current = displayTree;
  const searchTreeRef = useRef(searchResults.tree);
  searchTreeRef.current = searchResults.tree;
  /** The node at `path` among what the explorer shows: the loaded tree, or the search results. */
  const nodeAt = useCallback(
    (path: string): FileTreeNode | null =>
      findNode(displayTreeRef.current, path) ??
      (searchTreeRef.current ? findNode(searchTreeRef.current, path) : null),
    [],
  );

  useEffect(() => {
    setImportInFlight(vaultId, importBusy);
    const inFlight = importInFlightRef.current.size;
    return () => {
      if (inFlight === 0) setImportInFlight(vaultId, false);
    };
  }, [importBusy, setImportInFlight, vaultId]);

  useEffect(() => {
    if (importBusy || workspace.unsavedPrompt?.type !== "import_in_progress") return;
    dispatch({ type: "set_unsaved_prompt", prompt: null });
  }, [dispatch, importBusy, workspace.unsavedPrompt]);

  const treeMutated = useCallback(
    (revision: number) => dispatch({ type: "tree_mutated", revision }),
    [dispatch],
  );

  const syncTree = useCallback(async () => {
    treeMutated(await fs.getTreeRevision(vaultId));
  }, [fs, treeMutated, vaultId]);

  /** Show the tree core holds now: every shown folder listed again. */
  const reloadTree = useCallback(async () => {
    const answer = await relistTree();
    if (answer) {
      dispatch({ type: "tree_mutated", revision: answer.revision });
      return;
    }
    try {
      await syncTree();
    } catch {
      /* The caller still drops its placeholders. */
    }
  }, [dispatch, relistTree, syncTree]);

  /** What an import plans its names against: the loaded tree and every folder it may land in. */
  const importPlanTree = useCallback(
    async (parentPath: string, relativePaths: readonly string[]): Promise<FileTreeNode> => {
      try {
        const listed = await fs.listFolders(vaultId, importPlanFolders(parentPath, relativePaths));
        return applyFolderListings(treeRef.current, listed.folders);
      } catch {
        // The plan only names rows before core does; core's names win when they differ.
        return treeRef.current;
      }
    },
    [fs, vaultId],
  );

  const folderPresence = useTreeFolderPresence(tree, syncTree, searchResults.tree);

  const { toast, show: showToast, dismiss: dismissToast } = useToast(2800);
  const links = useVaultLinks(vaultId, active, vaultService, () =>
    showToast(t("modal.file_manager.toast.link_save_failed")),
  );

  /** Copy `text` out of this vault (`copyFromVault`); rejects when nothing was copied. */
  const copyText = useCallback((text: string) => copyFromVault(fs, vaultId, text), [fs, vaultId]);

  /** Put these files and folders in a plain-text vault's folder. */
  const sendToFolder = useCallback(
    async (paths: readonly string[]) => {
      try {
        const files = await fs.sendToFolder(vaultId, [...paths]);
        if (files > 0) {
          showToast(t("modal.file_manager.toast.folder_sending", { count: files }));
        }
        await syncTree();
      } catch (error) {
        showToast(t(mobileErrorI18nKey(error, "error.unexpected")));
      }
    },
    [fs, showToast, syncTree, t, vaultId],
  );

  /** Take these files and folders out of a plain-text vault's folder; the vault keeps them. */
  const removeFromFolder = useCallback(
    async (paths: readonly string[]) => {
      try {
        const { removed, kept } = await fs.removeFromFolder(vaultId, [...paths]);
        showToast(
          kept > 0
            ? t("modal.file_manager.toast.folder_kept", { count: kept })
            : t("modal.file_manager.toast.folder_removed", { count: removed }),
        );
        await syncTree();
      } catch (error) {
        showToast(t(mobileErrorI18nKey(error, "error.unexpected")));
      }
    },
    [fs, showToast, syncTree, t, vaultId],
  );

  /**
   * A file core found missing or damaged is marked in the tree, and the editor
   * says so: that failure fetches the mark and shows no toast. Any other
   * failure toasts.
   */
  const showReadFailed = useCallback(
    (_path: string, problem: FileProblem | null) => {
      if (problem) {
        void syncTree().catch(() => undefined);
        return;
      }
      showToast(t("modal.file_manager.toast.read_failed"));
    },
    [showToast, syncTree, t],
  );
  const {
    contents,
    storeSavedText,
    reload: reloadOpenTabs,
  } = useOpenTabContents({
    fs,
    vaultId,
    workspace,
    unresolvedImportPaths,
    onReadFailed: showReadFailed,
  });
  const sendOneToFolder = useCallback((path: string) => sendToFolder([path]), [sendToFolder]);
  const markOpened = useFolderFallback(
    workspace.activeTabPath,
    workspace.activeTabPath !== null && contents[workspace.activeTabPath]?.state === "too_large",
    folderPresence,
    sendOneToFolder,
  );

  /**
   * The vault's folder in the Files app — gates "Show in unlocked folder" and
   * Refresh. A phone has one only for a plain-text vault, and attaches none.
   */
  const osFolder = useOsFolderReady((id, path) => fs.osPath(id, path), vaultId, true);
  const osFolderAvailable = osFolder.ready;
  const { lost: osFolderLost, recheck: recheckOsFolder } = osFolder;

  useOsFolderSync({
    enabled: osFolderAvailable && active && !importBusy,
    poll: folderPresence === null,
    sync: syncTree,
    isVisible: () => AppState.currentState === "active",
    subscribeForeground: (onForeground) => {
      const sub = AppState.addEventListener("change", (next) => {
        if (next === "active") {
          void fs
            .syncPlainFolder(vaultId)
            .catch(() => undefined)
            .finally(onForeground);
        }
      });
      return () => sub.remove();
    },
  });

  const refreshInFlightRef = useRef(false);
  const refreshSpinTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refreshMountedRef = useRef(true);
  const [refreshing, setRefreshing] = useState(false);
  const searchRetryRef = useRef(searchResults.retry);
  searchRetryRef.current = searchResults.retry;
  const unresolvedImportPathsRef = useRef(unresolvedImportPaths);
  unresolvedImportPathsRef.current = unresolvedImportPaths;
  const explorerProblemsReloadRef = useRef<() => void>(() => undefined);

  useEffect(() => {
    refreshMountedRef.current = true;
    return () => {
      refreshMountedRef.current = false;
      if (refreshSpinTimerRef.current !== null) {
        clearTimeout(refreshSpinTimerRef.current);
        refreshSpinTimerRef.current = null;
      }
    };
  }, []);

  /** Force a full sync with any unlocked folder, relist shown folders, prune gone tabs, and reload open tabs. */
  const refreshExplorer = useCallback(async () => {
    if (refreshInFlightRef.current) return;
    refreshInFlightRef.current = true;
    if (refreshSpinTimerRef.current !== null) {
      clearTimeout(refreshSpinTimerRef.current);
      refreshSpinTimerRef.current = null;
    }
    const startedAt = Date.now();
    setRefreshing(true);
    try {
      await fs.syncPlainFolder(vaultId).catch(() => undefined);
      dispatch({ type: "clear_clean_drafts" });
      recheckOsFolder();

      const snapshot = workspaceRef.current;
      const cleanTabs = snapshot.openTabs.filter(
        (path) =>
          !snapshot.dirtyPaths.includes(path) &&
          !unresolvedImportPathsRef.current.has(path) &&
          !isImportWalkPlaceholderPath(path) &&
          !isImportQueueSlotPath(path),
      );
      const [, kinds] = await Promise.all([
        reloadTree(),
        cleanTabs.length > 0 ? fs.statPaths(vaultId, cleanTabs).catch(() => null) : null,
      ]);
      const gone = new Set<string>();
      if (kinds) {
        const currentDirty = new Set(workspaceRef.current.dirtyPaths);
        for (const path of cleanTabs) {
          if (!currentDirty.has(path) && kinds.get(path) !== "file") {
            gone.add(path);
          }
        }
        if (gone.size > 0) {
          dispatch({ type: "remove_paths", paths: [...gone] });
        }
      }
      await reloadOpenTabs(gone.size > 0 ? gone : undefined);
      explorerProblemsReloadRef.current();
      if (workspaceRef.current.explorerSearchQuery.trim()) {
        searchRetryRef.current();
      }
    } finally {
      refreshInFlightRef.current = false;
      if (refreshMountedRef.current) {
        const remaining = Math.max(0, 500 - (Date.now() - startedAt));
        if (remaining === 0) {
          setRefreshing(false);
        } else {
          refreshSpinTimerRef.current = setTimeout(() => {
            refreshSpinTimerRef.current = null;
            if (refreshMountedRef.current) setRefreshing(false);
          }, remaining);
        }
      }
    }
  }, [dispatch, fs, recheckOsFolder, reloadOpenTabs, reloadTree, vaultId]);

  useEffect(
    () => handleRefresh(vaultId, refreshExplorer),
    [handleRefresh, refreshExplorer, vaultId],
  );

  const openInSystemFileManager = useCallback(
    async (logicalPath: string) => {
      try {
        const answer = await fs.osPath(vaultId, logicalPath);
        if (answer.state !== "ready") {
          osFolderLost();
          showToast(t("error.vault_mount_failed"));
          return;
        }
        await revealInOsFileManager(answer.osPath);
      } catch (error) {
        const key = mobileErrorI18nKey(error, "modal.file_manager.toast.open_system_failed");
        if (key === "error.vault_mount_failed") osFolderLost();
        showToast(t(key));
      }
    },
    [fs, osFolderLost, showToast, t, vaultId],
  );

  const getEditorContent = useCallback(
    (path: string): string => {
      const draft = workspace.editorDrafts[path];
      if (draft) return draft.text;
      const content = contents[path];
      return content?.state === "loaded" ? content.text : "";
    },
    [contents, workspace.editorDrafts],
  );

  const {
    path: changedPath,
    ask: askChangedFile,
    answer: answerChangedFile,
  } = useChangedFileQuestion();
  const writeDirtyFile = useCallback(
    async (path: string): Promise<boolean> => {
      const saver: DraftSaver = {
        readFile: fs.getFileContent,
        writeFile: fs.setFileContent,
        workspaceOf: (id) => getEntry(id)?.workspace ?? null,
        markSaved: (_id, saved, text) => {
          storeSavedText(saved, text);
          dispatch({ type: "mark_saved", path: saved, content: text });
        },
        isCancelled: () => false,
      };
      let status = await saveDraft(saver, vaultId, path);
      if (status === "changed") {
        const answer = await askChangedFile(path);
        if (answer === "cancel") return false;
        if (answer === "use_file") {
          await reloadOpenTabs();
          dispatch({ type: "discard_draft", path });
          return true;
        }
        status = await saveDraft(saver, vaultId, path, true);
      }
      if (status === "saved") return true;
      showToast(
        t(
          status === "unread"
            ? "modal.file_manager.toast.read_failed"
            : "modal.file_manager.toast.save_failed",
        ),
      );
      return false;
    },
    [askChangedFile, dispatch, fs, getEntry, reloadOpenTabs, showToast, storeSavedText, t, vaultId],
  );

  /**
   * A file has one save on its way at most: another ask joins it, and it
   * writes what was typed meanwhile before it ends. `saving` turns on with the
   * ask, so Save answers at once while the write seals the vault.
   */
  const savesRef = useRef(new Map<string, Promise<boolean>>());
  const [saving, setSaving] = useState(false);
  const saveFile = useCallback(
    (path: string): Promise<boolean> => {
      const running = savesRef.current.get(path);
      if (running) return running;
      const save = writeDirtyFile(path).finally(() => {
        savesRef.current.delete(path);
        setSaving(savesRef.current.size > 0);
      });
      savesRef.current.set(path, save);
      setSaving(true);
      return save;
    },
    [writeDirtyFile],
  );

  const saveFiles = useCallback(
    async (paths: readonly string[]): Promise<boolean> => {
      for (const path of paths) {
        if (!workspaceRef.current.dirtyPaths.includes(path) || !fs.isFileEditable(vaultId, path)) {
          continue;
        }
        const ok = await saveFile(path);
        if (!ok) return false;
      }
      return true;
    },
    [fs, saveFile, vaultId],
  );

  const saveAllFiles = useCallback(() => saveFiles(workspaceRef.current.dirtyPaths), [saveFiles]);

  const [unsavedSaving, setUnsavedSaving] = useState(false);
  const unsavedSaveGenRef = useRef(0);

  const explorerSearch = useExplorerSearch(workspace, dispatch);
  const explorerProblems = useExplorerProblems(
    fs,
    vaultId,
    problemCount,
    workspace,
    dispatch,
    explorerSearch.show,
    entry.layoutGeneration,
  );
  explorerProblemsReloadRef.current = explorerProblems.reload;
  const showUnclaimedError = useCallback(
    (error: unknown) => showToast(t(mobileErrorI18nKey(error, "error.unexpected"))),
    [showToast, t],
  );
  const { run: runDelete, work: deleteWork, stop: stopDeletes } = useFileDeleteJobs(jobs);
  /** A delete's Stop ended its overwrite: what it had not reached was removed as it was. */
  const deleteStopped = useCallback(
    () => showToast(t("modal.file_manager.toast.delete_stopped")),
    [showToast, t],
  );
  const unclaimed = useVaultUnclaimed(
    fs,
    vaultId,
    { mutated: treeMutated, synced: syncTree, failed: showUnclaimedError, stopped: deleteStopped },
    runDelete,
  );

  /** Why the editor cannot show `path` (`editorFileProblem`). */
  const fileProblem = useCallback(
    (path: string): FileProblem | null =>
      editorFileProblem(explorerProblems.problems, path, contents[path]),
    [contents, explorerProblems.problems],
  );

  // A tab read a marked file in full, so core cleared its mark: fetch it.
  const markBehind = treeMarkBehindRead(explorerProblems.problems, contents);
  useEffect(() => {
    if (markBehind) void syncTree().catch(() => undefined);
  }, [markBehind, syncTree]);

  const openFile = useCallback(
    (path: string) => {
      if (
        isInternalVaultPath(path) ||
        isImportWalkPlaceholderPath(path) ||
        isImportQueueSlotPath(path)
      )
        return;
      if (unresolvedImportPaths.has(path)) importPeekRef.current = path;
      markOpened(path);
      dispatch({ type: "open_file", path });
    },
    [dispatch, markOpened, unresolvedImportPaths],
  );

  const createFile = useCallback(
    (parentPath: string) => {
      void fs
        .createFile(vaultId, parentPath, t("modal.file_manager.default.new_file"))
        .then(async (path) => {
          if (!path) {
            showToast(t("modal.file_manager.toast.create_failed"));
            return;
          }
          await syncTree();
          dispatch({ type: "expand_folder", path: parentPath, force: true });
          dispatch({ type: "mark_session_created", paths: [path] });
          dispatch({ type: "open_new_file", path });
          dispatch({ type: "start_rename", path });
        });
    },
    [dispatch, fs, showToast, syncTree, t, vaultId],
  );

  const createFolder = useCallback(
    (parentPath: string) => {
      void fs
        .createFolder(vaultId, parentPath, t("modal.file_manager.default.new_folder"))
        .then(async (path) => {
          if (!path) {
            showToast(t("modal.file_manager.toast.create_failed"));
            return;
          }
          await syncTree();
          dispatch({ type: "expand_folder", path: parentPath, force: true });
          dispatch({ type: "mark_session_created", paths: [path] });
          dispatch({ type: "start_rename", path });
        });
    },
    [dispatch, fs, showToast, syncTree, t, vaultId],
  );

  const beginImportSession = useCallback(() => {
    if (importAbortRef.current.signal.aborted) {
      importAbortRef.current = new AbortController();
    }
    const sessionId = importSessionSeqRef.current + 1;
    importSessionSeqRef.current = sessionId;
    importInFlightRef.current.add(sessionId);
    const startedAt = Date.now();
    setImportWork((work) =>
      work && work.stoppingSince === null ? work : { startedAt, stoppingSince: null },
    );
    return sessionId;
  }, []);

  const endImportSession = useCallback(
    (sessionId: number) => {
      importInFlightRef.current.delete(sessionId);
      setImportInFlight(vaultId, importInFlightRef.current.size > 0);
      setActiveImportWrites((prev) => dropActiveImportWritesForSession(prev, sessionId));
      if (importInFlightRef.current.size === 0) setImportWork(null);
    },
    [setImportInFlight, vaultId],
  );

  const clearImportSession = useCallback((sessionId: number) => {
    setPendingImports((prev) => dropSessionPending(prev, sessionId));
  }, []);

  /**
   * Windows of the files finished batches could not read on their way in,
   * shown one at a time in order. A phone opens no document before its copy,
   * since opening a cloud document may download it, so nothing is asked
   * ahead of the import.
   */
  const [leftOutReports, setLeftOutReports] = useState<ImportBlockedReport[]>([]);

  const revealImportNames = useCallback(
    (
      sessionId: number,
      parentPath: string,
      relativePaths: readonly string[],
      planTree: FileTreeNode = treeRef.current,
    ) => {
      const plan = planPendingImport(parentPath, relativePaths, sessionId, planTree);
      setPendingImports((prev) => replaceSessionPending(prev, sessionId, plan.entries));
      for (const folder of foldersToExpandForImportBatch(parentPath, relativePaths)) {
        dispatch({ type: "expand_folder", path: folder });
      }
      return plan.filePaths;
    },
    [dispatch],
  );

  const importFiles = useCallback(
    async (
      parentPath: string,
      files: readonly MobileImportFile[],
      options?: MobileImportOptions,
    ) => {
      const folder = options?.folder;
      const sessionId = options?.sessionId ?? beginImportSession();
      const signal = importAbortRef.current.signal;
      importPeekRef.current = null;
      try {
        // The room on the data folder's drive, before the first file. A
        // phone asks nothing before a batch, so a file the drive cannot hold
        // is left out and named at the end with the rest.
        let tooLarge: MobileImportFile[];
        try {
          tooLarge =
            files.length > 0 ? await filesTooLarge(files, (file) => file.size, fs.importRoom) : [];
        } catch (error) {
          clearImportSession(sessionId);
          showToast(
            importSpaceShortText(error, t) ?? t(mobileErrorI18nKey(error, "error.unexpected")),
          );
          return;
        }
        const fitted = files.filter((file) => !tooLarge.includes(file));
        const relativePaths = fitted.map((file) => file.relativePath);
        if (!folder && fitted.length > IMPORT_EXPLORER_SKELETON_ROWS) {
          setPendingImports((prev) =>
            replaceSessionPending(prev, sessionId, walkPlaceholderEntries(parentPath, sessionId)),
          );
          dispatch({ type: "expand_folder", path: parentPath });
          await yieldToPaint();
        }
        const planTree = await importPlanTree(parentPath, relativePaths);
        const filePaths = revealImportNames(sessionId, parentPath, relativePaths, planTree);
        await yieldToPaint();
        const progress = createImportProgress(filePaths, sessionId, {
          updateWrites: setActiveImportWrites,
          resolve: (planned, stored) => {
            if (stored) setTree((prev) => attachImportedPath(prev, stored));
            setPendingImports((prev) => dropResolvedPending(prev, planned, sessionId));
          },
          publish: (paths, landed, dropped) => {
            if (paths.length) dispatch({ type: "mark_session_created", paths });
            if (landed.length || dropped.length) {
              setPendingImports((prev) => applyImportFrame(prev, sessionId, landed, dropped));
            }
          },
        });
        const result = await importLogicalFiles(fitted, {
          vaultId,
          parentPath,
          folders: folder?.directories,
          ensureFolder: fs.ensureFolder,
          signal,
          importsAtOnce: phoneImportsAtOnce(nativeProcessorCount()),
          sourceAnswers: folder ? () => pickedFolderAnswers(folder.directoryUri) : undefined,
          importFile: async (id, parent, name, file) => {
            if (Platform.OS === "android" && file.uri.startsWith("content:")) {
              return withImportJob((job) => rpcImportContentUri(id, parent, name, file.uri, job));
            }
            const osPath = nativeOsPathFromImportUri(file.cacheUri ?? file.uri);
            if (osPath) {
              return withImportJob((job) =>
                fs.importFileFromOsPath(
                  id,
                  parent,
                  name,
                  osPath,
                  sourceFolderOf(osPath, file.relativePath),
                  job,
                ),
              );
            }
            const source = await uriByteSource(file);
            return fs.importFileFromBytes(id, parent, name, source);
          },
          ...progress.callbacks,
        }).finally(progress.flush);

        const stopped = signal.aborted;
        const walked = (folder?.unreadable ?? []).map((path) => ({
          path,
          reason: "unreadable" as const,
        }));
        const lost = importBlockedList(
          [...result.leftOut.items, ...walked],
          result.leftOut.count + walked.length,
          false,
        );
        const leftOut = withTooLarge(
          lost.count > 0 ? lost : null,
          tooLarge.map((file) => file.relativePath),
          fitted.length,
        );
        // A batch the person stopped reads as stopped, with the count of the
        // files it kept out.
        const report = leftOut
          ? leftOutReport(entry.displayName, {
              unreadable: leftOut,
              notReached: result.notReached,
              stopped,
              removed: false,
            })
          : null;
        if (report) setLeftOutReports((prev) => [...prev, report]);
        if (stopped && result.importedPaths.length === 0) {
          clearImportSession(sessionId);
          return;
        }

        if (!stopped && !importPeekRef.current) {
          const toOpen = result.importedPaths.find((path) => fs.isFileViewable(vaultId, path));
          if (toOpen) dispatch({ type: "open_file", path: toOpen });
        }
        const message = stopped
          ? formatStoppedImportToast(
              result.importedPaths.length,
              result.notReached + (leftOut?.count ?? 0),
              result,
              (key, vars) => t(key, vars),
            )
          : formatImportOutcomeToast(result.importedPaths.length, result, (key, vars) =>
              t(key, vars),
            );
        if (result.writeFailureName) {
          showToast(
            t("modal.file_manager.toast.import_write_failed", { name: result.writeFailureName }),
          );
        } else if (result.sourceGone) {
          showToast(t("error.import_source_gone"));
        } else if (folder) {
          const note = t("vault.create.option.import_folder_dot_note");
          showToast(message ? `${message} ${note}` : note, importToastMs(result));
        } else if (message) {
          showToast(message, importToastMs(result));
        }

        if (result.importedPaths.length === 0) {
          try {
            await syncTree();
          } catch {
            /* Placeholders for this batch are still cleared. */
          }
          clearImportSession(sessionId);
        } else {
          await reloadTree();
          clearImportSession(sessionId);
          for (const folder of result.foldersToExpand) {
            dispatch({ type: "expand_folder", path: folder });
          }
        }
      } catch {
        await reloadTree();
        clearImportSession(sessionId);
        if (!signal.aborted) {
          showToast(t("modal.file_manager.toast.import_seal_failed"));
        }
      } finally {
        endImportSession(sessionId);
        await finishMobileImportSession(files, folder?.directoryUri);
      }
    },
    [
      beginImportSession,
      clearImportSession,
      dispatch,
      endImportSession,
      entry.displayName,
      fs,
      importPlanTree,
      reloadTree,
      revealImportNames,
      setTree,
      showToast,
      syncTree,
      t,
      vaultId,
      withImportJob,
    ],
  );

  const importPickedFolder = useCallback(
    async (parentPath: string) => {
      let grant: { directoryUri: string; folderName: string } | null;
      try {
        grant = await pickImportFolderGrant();
      } catch (error) {
        if (error instanceof FolderPickerUnavailableError) {
          showToast(t("modal.file_manager.toast.import_folder_unavailable"));
          return;
        }
        throw error;
      }
      if (!grant) return;
      // Let go by `finishMobileImportSession`, whichever way the import ends.
      nativePickedTrees.hold(grant.directoryUri);
      const sessionId = beginImportSession();
      const signal = importAbortRef.current.signal;
      setPendingImports((prev) =>
        replaceSessionPending(prev, sessionId, walkPlaceholderEntries(parentPath, sessionId)),
      );
      dispatch({ type: "expand_folder", path: parentPath });
      await yieldToPaint();
      let handedOff = false;
      try {
        const listed = await listGrantedImportFolder(grant.directoryUri, grant.folderName, {
          onSnapshot: (files) => {
            if (signal.aborted || !importInFlightRef.current.has(sessionId)) return;
            revealImportNames(
              sessionId,
              parentPath,
              files.map((file) => file.relativePath),
            );
          },
          shouldStop: () => signal.aborted || !importInFlightRef.current.has(sessionId),
        });
        if (signal.aborted || !importInFlightRef.current.has(sessionId)) {
          clearImportSession(sessionId);
          return;
        }
        if (listed.files.length === 0 && listed.directories.length === 0) {
          clearImportSession(sessionId);
          showToast(t("modal.file_manager.toast.import_folder_empty"));
          return;
        }
        handedOff = true;
        await importFiles(parentPath, listed.files, {
          folder: listed,
          sessionId,
        });
      } catch {
        if (signal.aborted) return;
        await syncTree();
        clearImportSession(sessionId);
        showToast(t("modal.file_manager.toast.import_failed", { name: grant.folderName }));
      } finally {
        if (!handedOff && importInFlightRef.current.has(sessionId)) {
          endImportSession(sessionId);
          await finishMobileImportSession([], grant.directoryUri);
        }
      }
    },
    [
      beginImportSession,
      clearImportSession,
      dispatch,
      endImportSession,
      importFiles,
      revealImportNames,
      showToast,
      syncTree,
      t,
    ],
  );

  /**
   * Stop the import: the files still waiting are dropped, and the files being
   * written stop and leave nothing in the vault.
   */
  const cancelImports = useCallback(
    (by: JobStopBy = "user") => {
      const stoppingSince = Date.now();
      setImportWork((work) =>
        work && work.stoppingSince === null ? { ...work, stoppingSince } : work,
      );
      importAbortRef.current.abort();
      for (const job of importJobsRef.current) {
        void jobs.stop(job, by).catch(() => undefined);
      }
      setPendingImports([]);
      setActiveImportWrites([]);
    },
    [jobs],
  );

  /** Stop from the file manager's own import notice. */
  const stopImports = useCallback(() => cancelImports(), [cancelImports]);

  // Closing the vault from the list stops its import here.
  useEffect(
    () => handleImportCancel(vaultId, cancelImports),
    [cancelImports, handleImportCancel, vaultId],
  );

  const cancelImportAndDismiss = useCallback(() => {
    cancelImports();
    if (hasUnsavedWorkspaceChanges(workspace)) {
      dispatch({ type: "set_unsaved_prompt", prompt: { type: "dismiss_workspace" } });
      return;
    }
    dispatch({ type: "set_unsaved_prompt", prompt: null });
    onDismissConfirmed?.();
  }, [cancelImports, dispatch, onDismissConfirmed, workspace]);

  const nameErrorMessage = useCallback(
    (code: FileNameErrorCode) => t(fileNameErrorI18nKey(code)),
    [t],
  );

  const commitRename = useCallback(
    (path: string, rawName: string) => {
      const name = persistLogicalFileName(rawName);
      if (isInternalVaultFileName(name)) {
        showToast(t("modal.file_manager.toast.rename_reserved"));
        dispatch({ type: "cancel_rename" });
        return;
      }
      const error = validateFileName(name);
      if (error) {
        showToast(nameErrorMessage(error));
        dispatch({ type: "cancel_rename" });
        return;
      }
      if (fileBaseName(path) === name) {
        dispatch({ type: "cancel_rename" });
        return;
      }
      void (async () => {
        const listed = await fs.listFolders(vaultId, [getParentPath(path)]);
        const siblings = (listed.folders[0]?.children ?? [])
          .map((child) => child.name)
          .filter((n) => n !== fileBaseName(path));
        if (siblings.includes(name)) {
          showToast(nameErrorMessage("duplicate"));
          dispatch({ type: "cancel_rename" });
          return;
        }
        const newPath = await fs.renamePath(vaultId, path, name);
        if (!newPath) {
          showToast(t("modal.file_manager.toast.rename_failed"));
          dispatch({ type: "cancel_rename" });
          return;
        }
        await syncTree();
        dispatch({ type: "remap_paths", map: { [path]: newPath } });
        dispatch({ type: "cancel_rename" });
      })();
    },
    [dispatch, fs, nameErrorMessage, showToast, syncTree, t, vaultId],
  );

  /**
   * Move these rows, the top-most of them, into `toFolderPath` in one seal.
   * The first that cannot go refuses the whole move: nothing moves, and the
   * toast says why.
   */
  const movePaths = useCallback(
    (fromPaths: readonly string[], toFolderPath: string) => {
      const moving = topMostPaths(fromPaths).filter((path) => getParentPath(path) !== toFolderPath);
      if (moving.length === 0) return;
      void fs.movePaths(vaultId, moving, toFolderPath).then(
        async (moved) => {
          await syncTree();
          const map = Object.fromEntries(
            moved.filter(({ from, to }) => from !== to).map(({ from, to }) => [from, to]),
          );
          if (Object.keys(map).length > 0) dispatch({ type: "remap_paths", map });
        },
        (error: unknown) =>
          showToast(t(mobileErrorI18nKey(error, "modal.file_manager.toast.move_failed"))),
      );
    },
    [dispatch, fs, showToast, syncTree, t, vaultId],
  );

  /**
   * Take `targets` off the tree at once, with any import still on its way
   * into them, while core deletes them in one seal as one of the file
   * manager's delete jobs. Their tabs close once core confirms, so a failed
   * delete keeps their edits; it says so and shows the tree core holds. A
   * Stop before core started it leaves them where they were; a Stop after
   * keeps the delete.
   */
  const deleteNow = useCallback(
    (targets: readonly FileDeleteTarget[]) => {
      const paths = targets.map((target) => target.path);
      setTree((prev) => removeNodes(prev, paths));
      setPendingImports((prev) =>
        paths.reduce<PendingImportEntry[]>((left, path) => dropPendingUnder(left, path), prev),
      );
      setActiveImportWrites((prev) =>
        paths.reduce<ActiveImportWrite[]>(
          (left, path) => dropActiveImportWritesUnder(left, path),
          prev,
        ),
      );
      void runDelete((job) => fs.deletePaths(vaultId, paths, job)).then(async (ended) => {
        if (ended === "failed") {
          showToast(
            targets.length === 1
              ? t("modal.file_manager.toast.delete_failed", { name: targets[0]!.name })
              : t("modal.file_manager.toast.delete_group_failed", {
                  count: String(targets.length),
                }),
          );
          await reloadTree();
          return;
        }
        if (ended === "cancelled") {
          await reloadTree();
          return;
        }
        if (ended === "stopped") deleteStopped();
        dispatch({ type: "remove_paths", paths });
        await syncTree().catch(() => undefined);
      });
    },
    [deleteStopped, dispatch, fs, reloadTree, runDelete, setTree, showToast, syncTree, t, vaultId],
  );

  /**
   * Delete these rows, the top-most of them: asks first unless the vault's
   * settings say not to. The root, a placeholder, and a queue slot are never
   * deleted.
   */
  const requestDelete = useCallback(
    (paths: readonly string[]) => {
      const targets: FileDeleteTarget[] = [];
      for (const path of topMostPaths(paths)) {
        if (path === "/" || isImportWalkPlaceholderPath(path) || isImportQueueSlotPath(path)) {
          continue;
        }
        const node = nodeAt(path);
        if (node) targets.push({ path, name: node.name, isFolder: node.type === "folder" });
      }
      if (targets.length === 0) return;
      // A settings read that fails still asks: deleting is permanent.
      void vaultService
        .getSettings(vaultId)
        .then(
          (settings) => settings?.file_manager.confirm_delete !== false,
          () => true,
        )
        .then((asksFirst) => {
          if (asksFirst) dispatch({ type: "set_delete_targets", targets });
          else deleteNow(targets);
        });
    },
    [deleteNow, dispatch, nodeAt, vaultId, vaultService],
  );

  /** "Don't ask again" is saved in this vault's settings, where it can be turned back on. */
  const stopAskingBeforeDelete = useCallback(() => {
    void (async () => {
      const settings = await vaultService.getSettings(vaultId);
      if (!settings) throw new Error("vault settings unavailable");
      await vaultService.registerSettings(vaultId, {
        ...settings,
        file_manager: { ...settings.file_manager, confirm_delete: false },
      });
    })().catch(() => showToast(t("modal.file_manager.toast.confirm_delete_save_failed")));
  }, [showToast, t, vaultId, vaultService]);

  /**
   * The phone's selection mode: rows show a checkbox and a tap toggles one
   * (the group itself is the workspace's). RAM only. It ends with Done,
   * Android Back, or once its group is empty.
   */
  const [selecting, setSelecting] = useState(false);
  const startSelecting = useCallback(
    (path: string) => {
      dispatch({ type: "select_path", path });
      setSelecting(true);
    },
    [dispatch],
  );
  const stopSelecting = useCallback(() => {
    setSelecting(false);
    const active = workspaceRef.current.activeTabPath;
    // The selected look goes back to the file on screen.
    dispatch(active ? { type: "select_path", path: active } : { type: "clear_selection" });
  }, [dispatch]);
  const groupEmpty = workspace.selectedPaths.length === 0;
  useEffect(() => {
    if (selecting && groupEmpty) setSelecting(false);
  }, [groupEmpty, selecting]);

  const confirmDelete = useCallback(() => {
    const targets = workspace.deleteTargets;
    if (targets.length === 0) return;
    dispatch({ type: "set_delete_targets", targets: [] });
    deleteNow(targets);
  }, [deleteNow, dispatch, workspace.deleteTargets]);

  const confirmUnsaved = useCallback(() => {
    const prompt = workspace.unsavedPrompt;
    if (!prompt) return;

    switch (prompt.type) {
      case "close_tab":
        dispatch({
          type: "discard_unsaved_and",
          next: { type: "close_tab", path: prompt.path },
        });
        return;
      case "close_tabs":
        dispatch({
          type: "discard_unsaved_and",
          next: { type: "close_tabs", paths: prompt.paths },
        });
        return;
      case "dismiss_workspace":
        dispatch({
          type: "discard_unsaved_and",
          next: { type: "set_unsaved_prompt", prompt: null },
        });
        onDismissConfirmed?.();
        return;
      case "import_in_progress":
        cancelImportAndDismiss();
        return;
    }
  }, [cancelImportAndDismiss, dispatch, onDismissConfirmed, workspace.unsavedPrompt]);

  /**
   * The prompt stays up until the files are written: nothing can be edited
   * behind it, so the dismiss that follows cannot drop a newer change.
   */
  const confirmSaveUnsaved = useCallback(() => {
    const prompt = workspace.unsavedPrompt;
    if (!prompt || unsavedSaving) return;
    const generation = (unsavedSaveGenRef.current += 1);
    const stale = () => generation !== unsavedSaveGenRef.current;

    void (async () => {
      setUnsavedSaving(true);
      try {
        switch (prompt.type) {
          case "close_tab": {
            const ok = await saveFile(prompt.path);
            if (!ok || stale()) return;
            dispatch({
              type: "discard_unsaved_and",
              next: resolveUnsavedPrompt(workspace, prompt),
            });
            return;
          }
          case "close_tabs": {
            const ok = await saveFiles(prompt.paths);
            if (!ok || stale()) return;
            dispatch({
              type: "discard_unsaved_and",
              next: resolveUnsavedPrompt(workspace, prompt),
            });
            return;
          }
          case "dismiss_workspace": {
            const ok = await saveAllFiles();
            if (!ok || stale()) return;
            dispatch({
              type: "discard_unsaved_and",
              next: resolveUnsavedPrompt(workspace, prompt),
            });
            onDismissConfirmed?.();
            return;
          }
          case "import_in_progress":
            dispatch({ type: "set_unsaved_prompt", prompt: null });
        }
      } finally {
        if (!stale()) setUnsavedSaving(false);
      }
    })();
  }, [dispatch, onDismissConfirmed, saveAllFiles, saveFile, saveFiles, unsavedSaving, workspace]);

  /** Give up on a save past its budget. A write that lands later closes nothing. */
  const abandonUnsavedSave = useCallback(() => {
    unsavedSaveGenRef.current += 1;
    setUnsavedSaving(false);
    showToast(t("modal.file_manager.toast.save_failed"));
  }, [showToast, t]);

  const fileLoadError = useCallback(
    (path: string) =>
      contents[path]?.state === "failed"
        ? t("modal.file_manager.viewer.read_failed_body", { name: fileBaseName(path) })
        : null,
    [contents, t],
  );
  const isFileContentReady = useCallback(
    (path: string) => !unresolvedImportPaths.has(path) && path in contents,
    [contents, unresolvedImportPaths],
  );
  const isFileEditable = useCallback(
    (path: string) =>
      fs.isFileEditable(vaultId, path) &&
      contents[path]?.state === "loaded" &&
      !unresolvedImportPaths.has(path),
    [contents, fs, unresolvedImportPaths, vaultId],
  );
  const isFileViewable = useCallback(
    (path: string) =>
      fs.isFileViewable(vaultId, path) &&
      contents[path]?.state !== "too_large" &&
      contents[path]?.state !== "not_text",
    [contents, fs, vaultId],
  );
  const isFileImage = useCallback((path: string) => fs.isFileImage(vaultId, path), [fs, vaultId]);
  /** A PDF, audio, or video tab's size and stamp once core answered for it; its bytes are read by range. */
  const rangedFile = useCallback(
    (path: string) => {
      const content = contents[path];
      return content?.state === "ranged" ? { size: content.size, stamp: content.stamp } : null;
    },
    [contents],
  );
  /**
   * A range of a PDF the viewer shows could not be read (`code` from core): as
   * a failed read of its tab. An unreadable file reads the tree again, whose
   * mark says whether its data is missing or damaged.
   */
  const pdfReadFailed = useCallback(
    (path: string, code: string) =>
      showReadFailed(path, code === VAULT_ERROR_CODES.FILE_UNREADABLE ? "damaged" : null),
    [showReadFailed],
  );
  /**
   * The player could not read or decode a file: the tree is fetched again, so
   * a file core found damaged on the way shows as such in its tab.
   */
  const mediaFailed = useCallback(() => {
    void syncTree().catch(() => undefined);
  }, [syncTree]);
  const { mediaPosition, keepMediaPosition, saveMediaPosition, saveMediaPositions } =
    useMediaPositions(workspace, dispatch, entry.layoutGeneration);
  // A dismiss or a close writes the layout with where each player is.
  useEffect(
    () => handleLayoutFlush(vaultId, saveMediaPositions),
    [handleLayoutFlush, saveMediaPositions, vaultId],
  );
  const isImportPending = useCallback(
    (path: string) => unresolvedImportPaths.has(path),
    [unresolvedImportPaths],
  );
  const isImportProcessing = useCallback(
    (path: string) => processingPathSet.has(path),
    [processingPathSet],
  );

  return {
    vaultId,
    overwrite,
    tree,
    displayTree,
    treeStatus,
    retryTree,
    /** Expanded folders whose listing failed; each shows Retry (`retryFolder`). */
    failedFolders,
    retryFolder,
    /** Core's answer for the explorer search, while the query is not blank. */
    searchResults,
    nodeAt,
    workspace,
    getEditorContent,
    fileLoadError,
    isFileContentReady,
    isFileEditable,
    isFileViewable,
    isFileImage,
    rangedFile,
    pdfReadFailed,
    mediaFailed,
    mediaPosition,
    keepMediaPosition,
    saveMediaPosition,
    isImportPending,
    isImportProcessing,
    /** Same sets as the two checks above, for the explorer's rows. */
    pendingImportPaths: unresolvedImportPaths,
    processingImportPaths: processingPathSet,
    /** The window about a file another app wrote while its draft was open. */
    changedFile: { path: changedPath, answer: answerChangedFile },
    saveFile,
    saveFiles,
    saveAllFiles,
    saving,
    explorerSearch,
    explorerProblems,
    fileProblem,
    unclaimed,
    openFile,
    createFile,
    createFolder,
    importFiles,
    importPickedFolder,
    importBusy,
    importWork,
    /** The window of files an import left out, for `ImportBlockedModal`. */
    importBlocked: {
      report: leftOutReports[0] ?? null,
      onClose: () => setLeftOutReports((prev) => prev.slice(1)),
    },
    editorImportStartedAt,
    stopImports,
    cancelImportAndDismiss,
    commitRename,
    movePaths,
    selecting,
    startSelecting,
    stopSelecting,
    requestDelete,
    confirmDelete,
    links,
    stopAskingBeforeDelete,
    /** Running deletes, including Delete for good, for the Deleting files… line. */
    deleteWork,
    stopDeletes,
    toast,
    osFolderAvailable,
    refreshExplorer,
    refreshing,
    openInSystemFileManager,
    folderPresence,
    sendToFolder,
    removeFromFolder,
    showToast,
    copyText,
    dismissToast,
    confirmUnsaved,
    confirmSaveUnsaved,
    unsavedSaving,
    abandonUnsavedSave,
    dispatch,
  };
}

export type FileManagerApi = ReturnType<typeof useVaultFileManager>;

export function hasUnsavedEditableTabs(fm: FileManagerApi): boolean {
  return fm.workspace.dirtyPaths.some(
    (path) =>
      fm.isFileEditable(path) || !fm.isFileContentReady(path) || Boolean(fm.fileLoadError(path)),
  );
}
