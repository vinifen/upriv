import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  useBackupService,
  useDataFolderExportService,
  useJobService,
  useVaultGroupService,
  useLogService,
  useVaultLifecycleService,
  useVaultSecurityService,
  useVaultService,
} from "@/platform/services";
import { useAppSettingsContext } from "@/features/app/settings";
import { useAppRefresh } from "@/features/app/refresh";
import type {
  CreateVaultGroupAssignment,
  CreateVaultPasswords,
  CreateVaultResult,
} from "@upriv/shared";
import {
  DEFAULT_DELETE_MODE,
  RpcError,
  VAULT_ERROR_CODES,
  createDraftForImportSource,
  createDraftForScratchSource,
  createDraftFromBackup,
  groupIdContainingVault,
  applyPendingCreateGroupEffect,
  buildCreatingVaultListItem,
  buildPendingCreateGroupEffect,
  buildVaultWelcomeFiles,
  createDraftFromImportPackage,
  createVaultImportPackage,
  dataFolderCanDeleteInUse,
  dataFolderCanExport,
  importAnswer,
  importBlockedCopy,
  importQuestion,
  importedIntoText,
  importSpaceShortText,
  fileNameOfPath,
  vaultCanSaveBackupNow,
  vaultEditAllowed,
  vaultDeleteHold,
  isVaultDeleteUnfinished,
  resolveVaultListStatus,
  vaultRowControls,
  vaultRebuiltToast,
  vaultRowJobWork,
  vaultStatusLabelKey,
  windowFailure,
  windowShowsFailure,
  VAULT_DELETE_HOLD_I18N_KEY,
  displayNameToGroupId,
  resolveVaultDisplayStatus,
  storageModeIsPlaintext,
  mergePendingCreatingGroups,
  mergePendingCreatingVaults,
  pendingCreateGroupId,
  rollbackPendingCreateGroupEffect,
  filterVisibleVaults,
  filterVaultListRowsBySearch,
  shouldBumpDataFolderEpoch,
  isDataFolderGoneError,
  backupExportedToast,
  backupsFollowLaterText,
  backupSavedToast,
  shouldRecordVaultHidden,
  vaultIdsInHiddenGroups,
  vaultIdsUnhiddenByGroups,
  vaultGroupsUnavailable,
  vaultNamesTaken,
  type DeleteMode,
  type InsufficientRamOptions,
  kdfChangeToast,
  passwordChangeToast,
  type KdfChangeResult,
  type PasswordChangeFinishResult,
  type PasswordChangeResult,
  type VaultBackupEntry,
  type VaultDeleteRequest,
  type GroupedVaultSortMode,
  type PendingCreateGroupEffect,
  type VaultExportRun,
  type ImportAnswers,
  type ImportBlockedReport,
  type ImportIntoChoice,
  leftOutReport,
  type PlainRecordForget,
  type VaultGroup,
  type VaultGroupsUnavailable,
  type DataFolderExportInclude,
  type DataFolderExportTarget,
  type VaultList,
  type VaultListItem,
  type VaultListSort,
  type VaultListSortDirection,
  type VaultListViewMode,
  type VaultSettingsAreaId,
} from "@upriv/shared";
import { useFileManager } from "@/features/vaults/file-manager";
import { useTranslation, type I18nKey } from "@/i18n";
import { useVaultLifecycleActions } from "@/features/vaults/lifecycle";
import { useErrorToast } from "@/hooks/useErrorToast";
import {
  useBackupExportJob,
  useBackupMoveJob,
  useBackupsFollowJob,
  type CoreJob,
  useDataFolderDelete,
  useDataFolderExportJob,
  useFileManagerSelector,
  useImportIntoJob,
  useKdfChangeJob,
  usePasswordChangeJob,
  useOrphanedVaultJobs,
  useRefreshWhileImporting,
  useReloadAfterCopies,
  useStorageChangeJob,
  useUnfinishedSweep,
  useVaultBackupJob,
  useDeleteQueue,
  useVaultRebuildJob,
  type KdfChangeOutcome,
  type KdfChangeTarget,
  type PasswordChangeOutcome,
  type PasswordChangeTarget,
  type StorageChangeOutcome,
  type StorageChangeTarget,
  useOverwrite,
} from "@upriv/shared/react";
import { overwriteService } from "@/lib/rpc";
import { desktopErrorI18nKey } from "@/lib/errorMessages";
import { useDaemonReady } from "@/lib/useDaemonReady";
import { publishRunningWork, type RunningWorkItem } from "@/lib/runningWork";
import { useQuitCloseProgress } from "./useQuitCloseProgress";
import { useVaultListState } from "./useVaultListState";
import { useVaultListModals } from "./useVaultListModals";
import { useVaultImportDrop } from "./useVaultImportDrop";
import { useExportFolder } from "@/hooks/useExportFolder";
import { useVaultExportFolders } from "./useVaultExportFolders";
import type { VaultListDropSource } from "../lib/vaultImportDrop";

const NOTHING_BEYOND_ROWS: Omit<VaultList, "vaults"> = { takenNames: [], lettersLost: false };

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

/** A finished wizard's create, with what the person answered to its import so far. */
interface AskedCreate {
  result: CreateVaultResult;
  passwords: CreateVaultPasswords;
  answers: ImportAnswers;
}

export function useVaultListScreen() {
  const { t, locale } = useTranslation();
  const vaultService = useVaultService();
  const vaultGroupService = useVaultGroupService();
  const logService = useLogService();
  const dataFolderDelete = useDataFolderDelete();
  const { openFromVault, syncWithVaultList, cancelImports, refreshAll } = useFileManager();
  const fileManagerMaximized = useFileManagerSelector((state) => state.maximizedVaultId !== null);
  /** Vaults whose file manager is importing files; the quit overlay lists them. */
  const fileManagerImportVaultIds = useFileManagerSelector(
    (state) =>
      [...state.entries.values()]
        .filter((entry) => entry.importInFlight)
        .map((entry) => entry.vaultId),
    sameIds,
  );
  const {
    settings,
    listSearch,
    setListSearch,
    flushListSearch,
    patchSettings,
    reloadSettings,
    showHiddenVaultsSession,
    reportDataFolderIntegrityFailure,
    settingsOnDisk,
    dataFolderEpoch,
  } = useAppSettingsContext();
  useEffect(() => flushListSearch, [flushListSearch]);
  const showHiddenVaults = settings.ui.always_show_hidden_vaults || showHiddenVaultsSession;
  const {
    toast: toastState,
    show: showToast,
    showError: baseShowError,
    errorText,
    dismiss: dismissToast,
  } = useErrorToast();
  const showError = useCallback(
    (error: unknown, fallback: I18nKey = "error.unexpected", options?: InsufficientRamOptions) => {
      if (shouldBumpDataFolderEpoch(error)) {
        void reportDataFolderIntegrityFailure(error);
        return;
      }
      baseShowError(error, fallback, options);
    },
    [baseShowError, reportDataFolderIntegrityFailure],
  );
  const daemonReady = useDaemonReady();
  const blockOpenVaultIdsRef = useRef(new Set<string>());
  const groupedOrderGenRef = useRef<Map<string, number>>(new Map());
  const rowControlsRef = useRef(new Map<string, ReturnType<typeof vaultRowControls>>());
  const groupCollapsedGenRef = useRef<Map<string, number>>(new Map());
  /** Shared across root reorder + assign/ungroup + create-vault group apply. */
  const groupsMutateGenRef = useRef(0);
  const vaultOrderGenRef = useRef(0);

  const listDefaults = useMemo(
    () => ({
      initialSort: {
        mode: settings.ui.vault_list_sort,
        direction: settings.ui.vault_list_sort_direction,
      },
      initialViewMode: settings.ui.vault_list_view,
    }),
    [
      settings.ui.vault_list_sort,
      settings.ui.vault_list_sort_direction,
      settings.ui.vault_list_view,
    ],
  );

  const applyGroupListResultRef = useRef<(groups: VaultGroup[]) => void>(() => {});

  const persistGroupedVaultOrder = useCallback(
    (groupId: string, memberIds: string[]) => {
      const generation = (groupedOrderGenRef.current.get(groupId) ?? 0) + 1;
      groupedOrderGenRef.current.set(groupId, generation);
      void (async () => {
        try {
          await vaultGroupService.reorderVaults(groupId, memberIds);
          if (groupedOrderGenRef.current.get(groupId) !== generation) return;
          const listed = await vaultGroupService.list();
          if (groupedOrderGenRef.current.get(groupId) !== generation) return;
          applyGroupListResultRef.current(listed);
        } catch (error) {
          if (groupedOrderGenRef.current.get(groupId) !== generation) return;
          showError(error, "error.unexpected");
          try {
            const result = await vaultGroupService.list();
            if (groupedOrderGenRef.current.get(groupId) !== generation) return;
            applyGroupListResultRef.current(result);
          } catch (listError) {
            if (groupedOrderGenRef.current.get(groupId) !== generation) return;
            showError(listError, "error.unexpected");
          }
        }
      })();
    },
    [showError, vaultGroupService],
  );

  const persistRootGroupOrder = useCallback(
    (orders: { id: string; order: number }[]) => {
      if (orders.length === 0) return;
      const generation = ++groupsMutateGenRef.current;
      void (async () => {
        try {
          await vaultGroupService.reorder(orders);
          if (groupsMutateGenRef.current !== generation) return;
          const listed = await vaultGroupService.list();
          if (groupsMutateGenRef.current !== generation) return;
          applyGroupListResultRef.current(listed);
        } catch (error) {
          if (groupsMutateGenRef.current !== generation) return;
          showError(error, "error.unexpected");
          try {
            const result = await vaultGroupService.list();
            if (groupsMutateGenRef.current !== generation) return;
            applyGroupListResultRef.current(result);
          } catch (listError) {
            if (groupsMutateGenRef.current !== generation) return;
            showError(listError, "error.unexpected");
          }
        }
      })();
    },
    [showError, vaultGroupService],
  );

  const persistRootVaultOrder = useCallback(
    (orders: { id: string; order: number }[]) => {
      if (orders.length === 0 || !vaultService.canPersistSettings) return;
      const generation = ++vaultOrderGenRef.current;
      void (async () => {
        try {
          for (const { id, order } of orders) {
            if (vaultOrderGenRef.current !== generation) return;
            if (rowControlsRef.current.get(id)?.dragBlocked) continue;
            const settings = await vaultService.getSettings(id);
            if (!settings) continue;
            if (settings.vault.order === order) continue;
            await vaultService.registerSettings(id, {
              ...settings,
              vault: { ...settings.vault, order },
            });
          }
        } catch (error) {
          if (vaultOrderGenRef.current !== generation) return;
          showError(error, "error.unexpected");
        }
      })();
    },
    [showError, vaultService],
  );

  const persistVaultAssignedToGroup = useCallback(
    (targetGroupId: string, memberIds: string[]) => {
      const generation = ++groupsMutateGenRef.current;
      void (async () => {
        try {
          await vaultGroupService.update({ id: targetGroupId, vaults: memberIds });
          if (groupsMutateGenRef.current !== generation) return;
          const listed = await vaultGroupService.list();
          if (groupsMutateGenRef.current !== generation) return;
          applyGroupListResultRef.current(listed);
        } catch (error) {
          if (groupsMutateGenRef.current !== generation) return;
          showError(error, "error.unexpected");
          try {
            const result = await vaultGroupService.list();
            if (groupsMutateGenRef.current !== generation) return;
            applyGroupListResultRef.current(result);
          } catch (listError) {
            if (groupsMutateGenRef.current !== generation) return;
            showError(listError, "error.unexpected");
          }
        }
      })();
    },
    [showError, vaultGroupService],
  );

  const handleReorderBlocked = useCallback(
    (scope: "root" | "group" | "search") => {
      showToast(
        t(
          scope === "search"
            ? "toast.vault_list_reorder_needs_clear_search"
            : scope === "group"
              ? "toast.vault_group_reorder_needs_position_sort"
              : "toast.vault_list_reorder_needs_position_sort",
        ),
      );
    },
    [showToast, t],
  );

  const searchActive = listSearch.trim().length > 0;

  const listState = useVaultListState([], {
    ...listDefaults,
    showHiddenVaults,
    searchActive,
    onGroupedVaultsReordered: persistGroupedVaultOrder,
    onRootGroupsReordered: persistRootGroupOrder,
    onRootVaultsReordered: persistRootVaultOrder,
    vaultListShowDrag: settings.ui.vault_list_show_drag !== false,
    vaultListAllowDragIntoGroup: settings.ui.vault_list_allow_drag_into_group !== false,
    onVaultAssignedToGroup: persistVaultAssignedToGroup,
    onReorderBlocked: handleReorderBlocked,
  });

  const {
    isReady,
    initializeVaults,
    resetSessionWrites,
    initializeGroups,
    vaults,
    groups,
    displayRows,
    sort,
    setSort,
    viewMode,
    setViewMode,
    canReorder,
    vaultListShowDrag,
    vaultListAllowDragIntoGroup,
    draggingId,
    dragOverId,
    dragPointer,
    removeVault,
    addVault,
    touchSessionWrite,
    setVaultRuntimeState,
    updateVaultSettings,
    updateVaultKdf,
    updateVaultStorageMode,
    updateVaultOutsideBackups,
    markVaultsHidden,
    setGroupCollapsed,
    setGroups,
    onPointerDragStart,
    onPointerDragMove,
    onPointerDragEnd,
    onPointerDragCancel,
  } = listState;

  const pointerDrag = useMemo(
    () => ({
      onStart: onPointerDragStart,
      onMove: onPointerDragMove,
      onEnd: onPointerDragEnd,
      onCancel: onPointerDragCancel,
    }),
    [onPointerDragCancel, onPointerDragEnd, onPointerDragMove, onPointerDragStart],
  );

  useEffect(() => {
    const next = {
      mode: settings.ui.vault_list_sort,
      direction: settings.ui.vault_list_sort_direction,
    };
    setSort((prev) => (prev.mode === next.mode && prev.direction === next.direction ? prev : next));
  }, [setSort, settings.ui.vault_list_sort, settings.ui.vault_list_sort_direction]);

  useEffect(() => {
    setViewMode((prev) =>
      prev === settings.ui.vault_list_view ? prev : settings.ui.vault_list_view,
    );
  }, [setViewMode, settings.ui.vault_list_view]);

  const listRows = useMemo(
    () => filterVaultListRowsBySearch(displayRows, listSearch),
    [displayRows, listSearch],
  );
  const searchNoMatches = searchActive && listRows.length === 0 && displayRows.length > 0;

  const groupsRef = useRef(groups);
  groupsRef.current = groups;
  const vaultsRef = useRef(vaults);
  vaultsRef.current = vaults;

  /** Why the groups did not load; `null` once a list of them landed. */
  const [groupsUnavailable, setGroupsUnavailable] = useState<VaultGroupsUnavailable | null>(null);

  const applyGroupListResult = useCallback(
    (listed: VaultGroup[]) => {
      const previousGroups = groupsRef.current;
      const merged = mergePendingCreatingGroups(listed, pendingCreateGroupsRef.current.values());
      initializeGroups(merged);
      markVaultsHidden(vaultIdsUnhiddenByGroups(previousGroups, merged), false);
      markVaultsHidden(vaultIdsInHiddenGroups(merged), true);
      setGroupsUnavailable(null);
    },
    [initializeGroups, markVaultsHidden],
  );
  applyGroupListResultRef.current = applyGroupListResult;

  /**
   * The groups did not load: every vault shows without its group, and the
   * list says why. A newer Upriv's file has its own line; another error toasts.
   */
  const applyGroupsFailure = useCallback(
    (error: unknown) => {
      if (!settingsOnDisk && isDataFolderGoneError(error)) return;
      if (shouldBumpDataFolderEpoch(error)) {
        void reportDataFolderIntegrityFailure(error);
        return;
      }
      applyGroupListResult([]);
      const why = vaultGroupsUnavailable(error);
      setGroupsUnavailable(why);
      if (why === "failed") showError(error, "toast.refresh_failed");
    },
    [applyGroupListResult, reportDataFolderIntegrityFailure, settingsOnDisk, showError],
  );

  const reloadGroups = useCallback(async () => {
    const result = await vaultGroupService.list();
    applyGroupListResult(result);
  }, [applyGroupListResult, vaultGroupService]);

  const pendingCreatesRef = useRef<Map<string, VaultListItem>>(new Map());
  const pendingCreateGroupsRef = useRef<Map<string, PendingCreateGroupEffect>>(new Map());

  /** What the last list answer says besides its rows. */
  const [{ takenNames: otherTakenNames, lettersLost }, setBeyondRows] =
    useState<Omit<VaultList, "vaults">>(NOTHING_BEYOND_ROWS);
  const applyVaultList = useCallback(
    ({ vaults: rows, ...beyondRows }: VaultList, fetchStartedAt: number) => {
      for (const row of rows) {
        pendingCreatesRef.current.delete(row.id);
      }
      initializeVaults(
        mergePendingCreatingVaults(rows, [...pendingCreatesRef.current.values()]),
        fetchStartedAt,
      );
      setBeyondRows(beyondRows);
    },
    [initializeVaults],
  );

  const syncOpenVaults = useCallback(() => {
    const openPlainIds = vaultsRef.current
      .filter(
        (vault) =>
          storageModeIsPlaintext(vault.storageMode) && resolveVaultDisplayStatus(vault) === "open",
      )
      .map((vault) => vault.id);
    return refreshAll(openPlainIds);
  }, [refreshAll]);

  /** A group's settings are open; set once the modals are known, read when a refresh lands. */
  const groupSettingsOpenRef = useRef(false);
  const { isRefreshing, refresh } = useAppRefresh({
    syncOpenVaults,
    applyVaultList,
    applyGroups: (result) => {
      // Keep the open group's draft: its groups are not replaced under it.
      if (groupSettingsOpenRef.current) {
        showToast(t("toast.groups_refresh_blocked_settings"));
        return;
      }
      applyGroupListResult(result);
    },
    onGroupsError: applyGroupsFailure,
    onError: (error) => {
      if (!settingsOnDisk && isDataFolderGoneError(error)) return;
      if (shouldBumpDataFolderEpoch(error)) {
        void reportDataFolderIntegrityFailure(error);
        return;
      }
      showError(error, "toast.refresh_failed");
    },
  });

  const prevDataFolderEpochRef = useRef(dataFolderEpoch);
  useEffect(() => {
    if (prevDataFolderEpochRef.current !== dataFolderEpoch) {
      prevDataFolderEpochRef.current = dataFolderEpoch;
      resetSessionWrites();
    }
  }, [resetSessionWrites, dataFolderEpoch]);

  useEffect(() => {
    let cancelled = false;
    const fetchStartedAt = Date.now();
    // The groups load on their own: a failure there never stops the vault list.
    void vaultGroupService.list().then(
      (groupResult) => {
        if (!cancelled) applyGroupListResult(groupResult);
      },
      (error: unknown) => {
        if (!cancelled) applyGroupsFailure(error);
      },
    );
    void vaultService
      .listVaults()
      .then((list) => {
        if (cancelled) return;
        applyVaultList(list, fetchStartedAt);
      })
      .catch((error) => {
        if (cancelled) return;
        // Children stay mounted under Gate. First-run has no `.upriv` yet — do not
        // treat that as mid-session integrity (epoch bump / Setup "lost").
        if (!settingsOnDisk && isDataFolderGoneError(error)) return;
        if (shouldBumpDataFolderEpoch(error)) {
          void reportDataFolderIntegrityFailure(error);
          return;
        }
        showError(error, "toast.refresh_failed");
      });
    return () => {
      cancelled = true;
    };
  }, [
    applyGroupListResult,
    applyGroupsFailure,
    applyVaultList,
    reportDataFolderIntegrityFailure,
    settingsOnDisk,
    showError,
    vaultGroupService,
    dataFolderEpoch,
    vaultService,
  ]);

  useEffect(() => {
    syncWithVaultList(vaults);
  }, [syncWithVaultList, vaults]);

  const modals = useVaultListModals(vaults, groups);
  const vaultName = (vaultId: string) =>
    vaults.find((vault) => vault.id === vaultId)?.displayName ?? vaultId;
  groupSettingsOpenRef.current = modals.settingsGroupId !== null;
  const { lifecycleRequest, setLifecycleRequest } = modals;
  const exportFolders = useVaultExportFolders();
  const backupService = useBackupService();
  const securityService = useVaultSecurityService();
  const lifecycleService = useVaultLifecycleService();
  const jobs = useJobService();
  const overwrite = useOverwrite(jobs, overwriteService, t, showToast);
  const [backupListRefresh, setBackupListRefresh] = useState(0);
  /**
   * What the imports of new vaults asked, each until its window is closed: a
   * create that was queued may ask while another's window is open. Its row
   * stays, as creating, until the person answers.
   */
  const [askedImports, setAskedImports] = useState<(ImportBlockedReport & { vaultId: string })[]>(
    [],
  );
  /**
   * What the button of each of those windows runs again, by vault, with every
   * answer so far. Kept out of render state since it holds the new vault's
   * password; dropped when the window closes.
   */
  const askedRetriesRef = useRef(new Map<string, AskedCreate>());
  const askedImport: (ImportBlockedReport & { vaultId: string }) | null = askedImports[0] ?? null;
  /** The files each import left out on its way into a vault, until their window is closed. */
  const [leftOutImports, setLeftOutImports] = useState<ImportBlockedReport[]>([]);
  const quitClose = useQuitCloseProgress(vaults, setVaultRuntimeState);
  const backupJob = useVaultBackupJob(
    backupService,
    jobs,
    {
      onSaved: (vaultId, saved) => {
        updateVaultOutsideBackups(vaultId, saved.outsideBackups);
        const toast = backupSavedToast(saved, vaultName(vaultId), t);
        showToast(toast.message, toast.durationMs);
        setBackupListRefresh((token) => token + 1);
      },
      onFailed: (_vaultId, error) => showError(error, "toast.backup_now_failed"),
      onCancelled: () => {
        showToast(t("toast.backup_now_cancelled"));
      },
      onStopRefused: (_vaultId, error) => showError(error, "error.job_not_stoppable"),
    },
    { dataFolderEpoch, paused: quitClose.quitStarted },
  );
  const waitingBackups = backupJob.waiting;
  /** Read the rows again from core: a change or a delete moved a row's keys, state, or session. */
  const reloadVaults = useCallback(() => {
    const fetchStartedAt = Date.now();
    void vaultService.listVaults().then(
      (list) => applyVaultList(list, fetchStartedAt),
      (error: unknown) => showError(error, "toast.refresh_failed"),
    );
  }, [applyVaultList, showError, vaultService]);

  useUnfinishedSweep(vaultService, settingsOnDisk, dataFolderEpoch, {
    nameOf: vaultName,
    reload: reloadVaults,
    show: showToast,
    t,
  });

  const changeSeqRef = useRef(0);
  /** The settings window shows this screen of the vault, so it shows a failure itself. */
  const settingsShows = (vaultId: string, area: VaultSettingsAreaId) =>
    modals.settingsVaultId === vaultId && modals.settingsArea === area;
  const closeSettings = () => {
    modals.setSettingsVaultId(null);
    modals.setSettingsArea(null);
  };
  /** A change was made or stopped: its window closes, and a toast says what it did. */
  const changeEnded = (vaultId: string, area: VaultSettingsAreaId, message: string) => {
    if (settingsShows(vaultId, area)) closeSettings();
    showToast(message, 8000);
  };
  const [passwordOutcome, setPasswordOutcome] = useState<PasswordChangeOutcome | null>(null);
  const passwordEnded = (
    target: PasswordChangeTarget,
    result: PasswordChangeResult | PasswordChangeFinishResult | null,
  ) => {
    setPasswordOutcome({ ...target, error: null, seq: ++changeSeqRef.current });
    changeEnded(
      target.vaultId,
      "password",
      passwordChangeToast(target.kind, result, vaultName(target.vaultId), t),
    );
    reloadVaults();
  };
  const passwordChange = usePasswordChangeJob(securityService, jobs, {
    onChanged: (result, target) => passwordEnded(target, result),
    onFinished: (result, target) => passwordEnded(target, result),
    onFailed: (error, target) => {
      setPasswordOutcome({ ...target, error, seq: ++changeSeqRef.current });
      if (!settingsShows(target.vaultId, "password")) {
        showError(error, "error.settings_save_failed");
      }
      reloadVaults();
    },
    onCancelled: (target) => passwordEnded(target, null),
    onStopRefused: (error) => showError(error, "error.job_not_stoppable"),
  });
  const [kdfOutcome, setKdfOutcome] = useState<KdfChangeOutcome | null>(null);
  const kdfEnded = (target: KdfChangeTarget, result: KdfChangeResult | null) => {
    setKdfOutcome({ ...target, error: null, seq: ++changeSeqRef.current });
    changeEnded(target.vaultId, "kdf", kdfChangeToast(result, vaultName(target.vaultId), t));
    reloadVaults();
  };
  const kdfChange = useKdfChangeJob(securityService, jobs, {
    onChanged: (result, target) => {
      updateVaultKdf(target.vaultId, target.kdf);
      kdfEnded(target, result);
    },
    onFailed: (error, target) => {
      setKdfOutcome({ ...target, error, seq: ++changeSeqRef.current });
      if (!settingsShows(target.vaultId, "kdf")) {
        showError(error, "error.settings_save_failed", { lower: true });
      }
      reloadVaults();
    },
    onCancelled: (target) => kdfEnded(target, null),
    onStopRefused: (error) => showError(error, "error.job_not_stoppable"),
  });
  const [storageOutcome, setStorageOutcome] = useState<StorageChangeOutcome | null>(null);
  const storageEnded = (
    target: StorageChangeTarget,
    key: "toast.storage_changed" | "toast.storage_change_stopped",
  ) => {
    setStorageOutcome({ ...target, error: null, seq: ++changeSeqRef.current });
    changeEnded(target.vaultId, "storage", t(key, { name: vaultName(target.vaultId) }));
    reloadVaults();
  };
  const storageChange = useStorageChangeJob(securityService, jobs, {
    onChanged: (result, target) => {
      updateVaultStorageMode(target.vaultId, result.storage.mode);
      storageEnded(target, "toast.storage_changed");
    },
    onFailed: (error, target) => {
      setStorageOutcome({ ...target, error, seq: ++changeSeqRef.current });
      if (!settingsShows(target.vaultId, "storage")) {
        showError(error, "error.settings_save_failed");
      }
      reloadVaults();
    },
    onCancelled: (target) => storageEnded(target, "toast.storage_change_stopped"),
    onStopRefused: (error) => showError(error, "error.job_not_stoppable"),
  });
  /** The vault whose Import into vault window is open. */
  const [importIntoVaultId, setImportIntoVaultId] = useState<string | null>(null);
  /** An import into a vault the walk refused, until its window is closed. */
  const [refusedImportInto, setRefusedImportInto] = useState<ImportBlockedReport | null>(null);
  /** Runs that import again without the refused items. It holds the password, so it is no state. */
  const importIntoLeaveOutRef = useRef<(() => boolean) | null>(null);
  const closeImportInto = (vaultId: string) =>
    setImportIntoVaultId((current) => (current === vaultId ? null : current));
  // The vault's rows and its Backups window change once the import closes it.
  const importIntoSettled = () => {
    setBackupListRefresh((token) => token + 1);
    reloadVaults();
  };
  /** What the import questions' window shows. An import that asks goes first; the files an import left out wait their turn. */
  const importBlockedReport = askedImport ?? refusedImportInto ?? leftOutImports[0] ?? null;
  const importIntoErrorText = (error: unknown) =>
    importSpaceShortText(error, t) ?? errorText(error, "error.unexpected");
  const importInto = useImportIntoJob(vaultService, lifecycleService, jobs, {
    onImported: (result, target) => {
      if (result.storageReset) updateVaultStorageMode(target.vaultId, "encrypted");
      showToast(importedIntoText(result, target.vaultName, t), 8000);
      const leftOut = leftOutReport(target.vaultName, result);
      if (leftOut) setLeftOutImports((waiting) => [...waiting, leftOut]);
      closeImportInto(target.vaultId);
      importIntoSettled();
    },
    onBlocked: (blocked, target, leaveOut) => {
      importIntoLeaveOutRef.current = leaveOut;
      setRefusedImportInto({ vaultName: target.vaultName, blocked, stage: "refused" });
    },
    onFailed: (error, target) => {
      if (shouldBumpDataFolderEpoch(error)) {
        closeImportInto(target.vaultId);
        void reportDataFolderIntegrityFailure(error);
        return;
      }
      // The open window says why, and keeps what was typed and chosen.
      if (!windowShowsFailure(error, target.vaultId, importIntoVaultId)) {
        closeImportInto(target.vaultId);
        showToast(importIntoErrorText(error), 8000);
      }
      importIntoSettled();
    },
    onCancelled: (target) => {
      showToast(t("toast.import_into_stopped_nothing", { name: target.vaultName }));
      closeImportInto(target.vaultId);
      importIntoSettled();
    },
    onStopRefused: (error) => showError(error, "error.job_not_stoppable"),
  });
  /** Start the import the window chose. False, with a toast, while another runs. */
  const startImportInto = (vault: VaultListItem, choice: ImportIntoChoice, password: string) => {
    const target = {
      vaultId: vault.id,
      vaultName: vault.displayName,
      sourceName: choice.source.name,
    };
    if (!importInto.importInto(target, choice, password)) {
      showToast(t("toast.import_into_busy"));
      return false;
    }
    return true;
  };
  /** The lifecycle's open with a password, set once it exists below. */
  const openWithPasswordRef = useRef<(vaultId: string, password: string) => boolean>(() => false);
  const rebuild = useVaultRebuildJob(securityService, jobs, {
    onRebuilt: (result, { vaultId }, password) => {
      // The header and the index are sealed and recorded: the vault is closed, not in recovery.
      setVaultRuntimeState(vaultId, { session: null, autoClosed: false });
      showToast(vaultRebuiltToast(result, vaultName(vaultId), t));
      reloadVaults();
      // Ready to use: it opens with the password the rebuild ran with. The
      // rebuild no longer holds it, though the list has not drawn that yet.
      if (!password) return;
      blockOpenVaultIdsRef.current.delete(vaultId);
      openWithPasswordRef.current(vaultId, password);
    },
    onFailed: (error) => showError(error, "toast.vault_rebuild_failed"),
    onCancelled: () => showToast(t("error.job_stopped")),
    onStopRefused: (error) => showError(error, "error.job_not_stoppable"),
  });
  /** The Delete now that waits for its confirmation, from the row's More options. */
  const [deleteNowAsk, setDeleteNowAsk] = useState<string | null>(null);
  // The Backups window reads its list again, and the rows their outside
  // backups (`outsideBackups`), once a delete or a move of backups ends.
  const backupsChanged = () => {
    setBackupListRefresh((token) => token + 1);
    reloadVaults();
  };
  const deletes = useDeleteQueue(
    vaultService,
    backupService,
    jobs,
    {
      onDone: (done) => {
        const name = done.item.displayName;
        if (done.kind === "vault") {
          const params = { name, folder: done.outcome.folder ?? "" };
          showToast(
            done.outcome.outside === "kept"
              ? t("toast.vault_deleted_outside_kept", params)
              : done.outcome.outside === "failed"
                ? t("toast.vault_deleted_outside_failed", params)
                : t("toast.vault_deleted", params),
          );
          forgetDeletedVault(done.item.vaultId);
          return;
        }
        const { removed, keptFolders } = done.outcome;
        showToast(
          keptFolders.length > 0
            ? t("toast.backups_delete_kept", { name })
            : removed === 1
              ? t("toast.backups_deleted_one", { name })
              : t("toast.backups_deleted", { name, count: String(removed) }),
        );
        backupsChanged();
      },
      // A refusal leaves everything as it was; a failure once the delete
      // began leaves its marks, and Continue finishes it.
      onFailed: (error, item) => {
        if (shouldBumpDataFolderEpoch(error)) {
          void reportDataFolderIntegrityFailure(error);
          return;
        }
        if (item.kind === "backups") {
          showError(error, "toast.backup_delete_failed");
          backupsChanged();
        } else {
          showError(error);
          reloadVaults();
        }
      },
      onStopped: (item) => {
        if (item.kind === "backups") {
          showToast(t("toast.backups_delete_stopped", { name: item.displayName }));
          backupsChanged();
        } else {
          showToast(t("toast.vault_delete_stopped", { name: item.displayName }));
          reloadVaults();
        }
      },
    },
    {
      paused: quitClose.quitStarted,
      blocked: dataFolderDelete.busy,
      dataFolderEpoch: dataFolderEpoch,
    },
  );
  const backupExportFolder = useExportFolder(t("modal.backup.export_picker_title"));
  const backupExport = useBackupExportJob(backupService, jobs, {
    onExported: (written) => {
      const toast = backupExportedToast(written, t);
      showToast(toast.message, toast.durationMs);
    },
    onFailed: (error) => {
      if (shouldBumpDataFolderEpoch(error)) {
        void reportDataFolderIntegrityFailure(error);
        return;
      }
      showError(error, "toast.backup_export_failed");
    },
    onCancelled: () => {
      showToast(t("toast.backup_export_cancelled"));
    },
    onStopRefused: (error) => showError(error, "error.job_not_stoppable"),
  });
  const backupMove = useBackupMoveJob(backupService, jobs, {
    onMoved: (count) => {
      showToast(
        count === 1
          ? t("toast.backups_moved_one")
          : t("toast.backups_moved", { count: String(count) }),
      );
    },
    onFailed: (error) => {
      if (shouldBumpDataFolderEpoch(error)) {
        void reportDataFolderIntegrityFailure(error);
        return;
      }
      showError(error, "modal.backup.move_failed");
    },
    onCancelled: () => {
      showToast(t("toast.backup_move_stopped"));
    },
    onStopRefused: (error) => showError(error, "error.job_not_stoppable"),
    onEnded: backupsChanged,
  });
  const backupsFollowEnded = (waiting: readonly string[]) => {
    backupsChanged();
    const later = backupsFollowLaterText(waiting, t);
    if (later) showToast(later, 8000);
  };
  const {
    work: backupsFollowing,
    follow: followBackups,
    stop: stopBackupsFollow,
  } = useBackupsFollowJob(
    backupService,
    jobs,
    {
      onEnded: backupsFollowEnded,
      onFailed: (error, waiting) => {
        if (shouldBumpDataFolderEpoch(error)) void reportDataFolderIntegrityFailure(error);
        else backupsFollowEnded(waiting);
      },
      onStopRefused: (error) => showError(error, "error.job_not_stoppable"),
    },
    { paused: quitClose.quitStarted, dataFolderEpoch },
  );
  const dataFolderExportService = useDataFolderExportService();
  const dataFolderExport = useDataFolderExportJob(dataFolderExportService, jobs, {
    onExported: (written) => {
      showToast(t("toast.data_folder_exported", { name: fileNameOfPath(written.path) }));
    },
    onFailed: (error) => {
      if (shouldBumpDataFolderEpoch(error)) {
        void reportDataFolderIntegrityFailure(error);
        return;
      }
      // The Data folder window says why in the card of the choice it copied.
      if (!modals.dataFolderOpen) showError(error, "toast.data_folder_export_failed");
    },
    onCancelled: () => {
      showToast(t("toast.data_folder_export_cancelled"));
    },
    onStopRefused: (error) => showError(error, "error.job_not_stoppable"),
  });
  // An export of the data folder in use holds every vault: none may open
  // until it ends. A copy of another data folder holds that folder alone.
  const dataFolderExportHolds = dataFolderExport.job?.target.inUse === true;
  // A delete in the queue, running or waiting, holds its vault too, and so
  // does an import into it.
  blockOpenVaultIdsRef.current = new Set(
    [
      passwordChange.job?.vaultId,
      kdfChange.job?.vaultId,
      storageChange.job?.vaultId,
      rebuild.job?.vaultId,
      backupJob.job?.vaultId,
      ...waitingBackups.map((item) => item.vaultId),
      importInto.job?.vaultId,
      ...deletes.pipeline.deletingVaultIds,
      ...deletes.pipeline.deletingBackupsVaultIds,
      ...(dataFolderExportHolds ? vaults.map((vault) => vault.id) : []),
    ].filter((id): id is string => id != null),
  );

  const settingsPersistVaultIdsRef = useRef(new Set<string>());

  useEffect(() => {
    if (!lifecycleRequest || !blockOpenVaultIdsRef.current.has(lifecycleRequest.vaultId)) return;
    setLifecycleRequest(null);
  }, [
    backupJob.job,
    waitingBackups,
    dataFolderExport.job,
    deletes.pipeline,
    importInto.job,
    lifecycleRequest,
    passwordChange.job,
    rebuild.job,
    setLifecycleRequest,
    storageChange.job,
    kdfChange.job,
  ]);

  const lifecycle = useVaultLifecycleActions({
    vaults,
    setVaultRuntimeState,
    modals,
    showToast,
    showError,
    dismissToast,
    t,
    settingsPersistVaultIdsRef,
    blockOpenVaultIdsRef,
    onStorageReset: (vaultId) => updateVaultStorageMode(vaultId, "encrypted"),
    onOutsideBackups: updateVaultOutsideBackups,
    reloadVaults,
  });
  const closeBackup = lifecycle.pipeline.closeBackup;
  const closeBackupVaultId = closeBackup?.vaultId ?? null;
  const closeBackupSeenRef = useRef<string | null>(null);
  // A close's backup that ended put a zip in place: the open Backups window lists it.
  useEffect(() => {
    if (closeBackupSeenRef.current !== null && closeBackupVaultId === null) {
      setBackupListRefresh((token) => token + 1);
    }
    closeBackupSeenRef.current = closeBackupVaultId;
  }, [closeBackupVaultId]);
  useReloadAfterCopies(
    lifecycle.exportJob !== null ||
      backupJob.job !== null ||
      dataFolderExport.job !== null ||
      closeBackup !== null,
    reloadVaults,
  );
  openWithPasswordRef.current = lifecycle.openWithPassword;
  // The Export window follows its vault's export while one runs.
  const shownExportJob =
    lifecycle.exportJob?.vaultId === modals.exportVaultId ? lifecycle.exportJob : null;
  const exportRun: VaultExportRun | null = shownExportJob
    ? {
        format: shownExportJob.format,
        archiveUnencrypted: shownExportJob.archiveUnencrypted,
        startedAt: shownExportJob.startedAt,
        progress: shownExportJob.progress,
        stoppingSince: shownExportJob.stoppingSince,
      }
    : null;

  const handleSortChange = useCallback(
    (next: VaultListSort) => {
      setSort(next);
      void patchSettings({
        ui: {
          vault_list_sort: next.mode,
          vault_list_sort_direction: next.direction,
        },
      });
    },
    [patchSettings, setSort],
  );

  const handleViewModeChange = useCallback(
    (next: VaultListViewMode) => {
      setViewMode(next);
      void patchSettings({ ui: { vault_list_view: next } });
    },
    [patchSettings, setViewMode],
  );

  const takenNames = useMemo(
    () => [...vaultNamesTaken(vaults), ...otherTakenNames],
    [otherTakenNames, vaults],
  );
  const existingOrders = useMemo(() => vaults.map((vault) => vault.order ?? 0), [vaults]);
  const visibleVaults = useMemo(
    () => filterVisibleVaults(vaults, showHiddenVaults),
    [showHiddenVaults, vaults],
  );
  const passwordJob = passwordChange.job;
  const changeBackup = passwordChange.backupStep;
  const changeBackupVaultId = changeBackup?.vaultId ?? null;
  const changeBackupSeenRef = useRef<string | null>(null);
  // Back up first that ended may have put a zip in place: the open Backups window lists it.
  useEffect(() => {
    if (changeBackupSeenRef.current !== null && changeBackupVaultId === null) {
      setBackupListRefresh((token) => token + 1);
    }
    changeBackupSeenRef.current = changeBackupVaultId;
  }, [changeBackupVaultId]);
  const kdfJob = kdfChange.job;
  const storageJob = storageChange.job;
  const rebuildJob = rebuild.job;
  const backupNowJob = backupJob.job;
  const backupWriteJob = backupJob.forVault(modals.backupVault?.id);
  const deletePipeline = deletes.pipeline;
  const runningDelete = deletes.running;
  const importIntoJob = importInto.job;
  const importCloseBackup = importInto.closeBackup;
  const ownIngestVaultIds = useMemo(
    () => [
      ...(lifecycle.pipelineListStatus.creatingVaultIds ?? []),
      ...askedImports.map((asked) => asked.vaultId),
      ...(lifecycle.pipelineListStatus.importingVaultIds ?? []),
      ...(importIntoJob ? [importIntoJob.vaultId] : []),
    ],
    [
      askedImports,
      importIntoJob,
      lifecycle.pipelineListStatus.creatingVaultIds,
      lifecycle.pipelineListStatus.importingVaultIds,
    ],
  );
  const orphanedJobs = useOrphanedVaultJobs(vaults, ownIngestVaultIds, jobs, {
    onJobEnded: reloadVaults,
    onStopRefused: (error) => showError(error, "error.job_not_stoppable"),
  });
  const pipelineListStatus = useMemo(() => {
    // A close this window started keeps its own row; the quit only adds the rest.
    const rowWork = new Map([
      ...orphanedJobs.rowWork,
      ...quitClose.rowWork,
      ...lifecycle.pipelineListStatus.rowWork,
    ]);
    for (const job of [passwordJob, kdfJob, storageJob, rebuildJob, backupNowJob, importIntoJob]) {
      if (!job) continue;
      rowWork.set(
        job.vaultId,
        vaultRowJobWork({
          startedAt: job.startedAt,
          stoppable: job.progress?.stoppable ?? true,
          stoppingSince: job.stoppingSince,
        }),
      );
    }
    for (const item of waitingBackups) {
      rowWork.set(item.vaultId, {
        startedAt: null,
        timed: true,
        stop: "cancel",
        stoppingSince: null,
      });
    }
    if (changeBackup) {
      rowWork.set(
        changeBackup.vaultId,
        vaultRowJobWork({
          startedAt: changeBackup.startedAt,
          stoppable: changeBackup.progress.stoppable,
          stoppingSince: changeBackup.stoppingSince,
        }),
      );
    }
    if (importInto.rotatingId) {
      rowWork.set(importInto.rotatingId, {
        startedAt: importIntoJob?.startedAt ?? null,
        timed: true,
        stop: null,
        stoppingSince: null,
      });
    }
    if (importCloseBackup) {
      rowWork.set(
        importCloseBackup.vaultId,
        vaultRowJobWork({
          startedAt: importCloseBackup.startedAt,
          stoppable: importCloseBackup.progress?.stoppable ?? true,
          stoppingSince: importCloseBackup.stoppingSince,
        }),
      );
    }
    // A waiting delete's row cancels it; the running one has no row Stop:
    // Delete now, in More options, ends it early.
    for (const [vaultId, work] of deletePipeline.rowWork) rowWork.set(vaultId, work);
    return {
      ...lifecycle.pipelineListStatus,
      // A create that asked waits for its window's answer, still creating.
      creatingVaultIds: [
        ...(lifecycle.pipelineListStatus.creatingVaultIds ?? []),
        ...askedImports.map((asked) => asked.vaultId),
      ],
      importingVaultIds: [
        ...(lifecycle.pipelineListStatus.importingVaultIds ?? []),
        ...(importIntoJob && importCloseBackup?.vaultId !== importIntoJob.vaultId
          ? [importIntoJob.vaultId]
          : []),
      ],
      importIntoVaultIds: importIntoJob ? [importIntoJob.vaultId] : undefined,
      closingVaultIds: [
        ...new Set([
          ...(lifecycle.pipelineListStatus.closingVaultIds ?? []),
          ...quitClose.closingVaultIds,
        ]),
      ],
      rotatingVaultIds: [
        ...(lifecycle.pipelineListStatus.rotatingVaultIds ?? []),
        ...quitClose.rotatingVaultIds,
        ...(importInto.rotatingId ? [importInto.rotatingId] : []),
      ],
      erasingVaultIds: [
        ...new Set([
          ...(lifecycle.pipelineListStatus.erasingVaultIds ?? []),
          ...quitClose.erasingVaultIds,
        ]),
      ],
      backingUpVaultIds: [
        ...new Set([
          ...(lifecycle.pipelineListStatus.backingUpVaultIds ?? []),
          ...quitClose.backingUpVaultIds,
        ]),
      ],
      recoveringVaultIds: [
        ...(lifecycle.pipelineListStatus.recoveringVaultIds ?? []),
        ...(rebuildJob ? [rebuildJob.vaultId] : []),
      ],
      passwordChangeVaultIds: passwordJob ? [passwordJob.vaultId] : undefined,
      kdfChangeVaultIds: kdfJob ? [kdfJob.vaultId] : undefined,
      storageChangeVaultIds: storageJob ? [storageJob.vaultId] : undefined,
      deletingVaultIds: deletePipeline.deletingVaultIds,
      deletingBackupsVaultIds: deletePipeline.deletingBackupsVaultIds,
      overwritingDeleteVaultIds: deletePipeline.overwritingDeleteVaultIds,
      deleteNowVaultIds: deletePipeline.deleteNowVaultIds,
      // A password change writing its Back up first zip, or an import's close
      // writing its backup, shows as backing up.
      backupJobVaultIds: [
        ...(backupNowJob ? [backupNowJob.vaultId] : []),
        ...waitingBackups.map((item) => item.vaultId),
        ...(changeBackupVaultId !== null ? [changeBackupVaultId] : []),
        ...(importCloseBackup ? [importCloseBackup.vaultId] : []),
      ],
      backupCopyVaultIds: [
        ...[backupExport.job, backupMove.job].flatMap((job) => (job ? [job.vaultId] : [])),
        ...backupsFollowing.keys(),
      ],
      backupsFollowing,
      dataFolderExporting: dataFolderExportHolds,
      rowWork,
    };
  }, [
    askedImports,
    backupExport.job,
    backupMove.job,
    backupsFollowing,
    backupNowJob,
    waitingBackups,
    changeBackup,
    importInto.rotatingId,
    changeBackupVaultId,
    dataFolderExportHolds,
    deletePipeline,
    importCloseBackup,
    importIntoJob,
    lifecycle.pipelineListStatus,
    orphanedJobs.rowWork,
    passwordJob,
    quitClose,
    rebuildJob,
    storageJob,
    kdfJob,
  ]);

  useRefreshWhileImporting(vaults, ownIngestVaultIds, reloadVaults);

  const {
    cancel: cancelDelete,
    deleteNow: deleteNowRunning,
    enqueue: enqueueDelete,
    waiting: waitingDeletes,
  } = deletes;
  /** Stop the work a row shows, whichever owner runs it, or cancel its waiting backup or delete. */
  const stopRowWork = useCallback(
    (vaultId: string) => {
      const queuedBackup = waitingBackups.find((item) => item.vaultId === vaultId);
      if (queuedBackup) return backupJob.cancel(queuedBackup.id);
      const deleteWork = deletePipeline.rowWork.get(vaultId);
      if (deleteWork) {
        // A running delete has no row Stop. A row whose deletes all wait
        // cancels every one of them: nothing was touched for them.
        if (deleteWork.stop !== "ready") return;
        for (const item of waitingDeletes) {
          if (item.vaultId === vaultId) cancelDelete(item.id);
        }
        return;
      }
      if (changeBackupVaultId === vaultId) return passwordChange.skipBackup();
      if (lifecycle.pipeline.closeBackup?.vaultId === vaultId)
        return lifecycle.hurryRunningClose(vaultId, true);
      if (passwordJob?.vaultId === vaultId) passwordChange.stop();
      else if (kdfJob?.vaultId === vaultId) kdfChange.stop();
      else if (storageJob?.vaultId === vaultId) storageChange.stop();
      else if (rebuildJob?.vaultId === vaultId) rebuild.stop();
      else if (backupNowJob?.vaultId === vaultId) backupJob.stop();
      else if (importCloseBackup?.vaultId === vaultId) importInto.stopBackup();
      else if (importIntoJob?.vaultId === vaultId) importInto.stop();
      else if (!orphanedJobs.stop(vaultId)) lifecycle.stopVaultWork(vaultId);
    },
    [
      changeBackupVaultId,
      backupJob,
      waitingBackups,
      backupNowJob,
      cancelDelete,
      deletePipeline,
      importCloseBackup,
      importInto,
      importIntoJob,
      lifecycle,
      orphanedJobs,
      passwordChange,
      passwordJob,
      rebuild,
      rebuildJob,
      storageChange,
      storageJob,
      kdfChange,
      kdfJob,
      waitingDeletes,
    ],
  );

  // Everything running, for the quit overlay; the counts go to Electron main,
  // which asks before quitting and keeps the computer awake meanwhile.
  const closingCount = pipelineListStatus.closingVaultIds?.length ?? 0;
  useEffect(() => {
    const nameOf = (vaultId: string) =>
      vaults.find((vault) => vault.id === vaultId)?.displayName ?? vaultId;
    const items: RunningWorkItem[] = [];
    for (const [vaultId, work] of pipelineListStatus.rowWork) {
      // Quit drops waiting backups and deletes before they touch disk.
      if (work.stop === null || work.stop === "cancel" || deletePipeline.rowWork.has(vaultId))
        continue;
      const vault = vaults.find((item) => item.id === vaultId);
      const status = vault ? resolveVaultListStatus(vault, pipelineListStatus) : "closed";
      items.push({
        key: `row:${vaultId}`,
        label: `${nameOf(vaultId)} · ${t(vaultStatusLabelKey(status, vaultId, pipelineListStatus))}`,
        startedAt: work.startedAt,
        stoppingSince: work.stoppingSince,
        stoppable: work.stop !== "final",
        stop: () => stopRowWork(vaultId),
      });
    }
    const listJob = (
      key: string,
      job: CoreJob<object> | null,
      subject: string,
      action: I18nKey,
      stop: () => void,
    ) => {
      if (!job) return;
      items.push({
        key,
        label: `${subject} · ${t(action)}`,
        startedAt: job.startedAt,
        stoppingSince: job.stoppingSince,
        stoppable: job.progress?.stoppable ?? true,
        stop,
      });
    };
    listJob(
      "external_overwrite",
      overwrite.job,
      t("overwrite.title"),
      overwrite.job?.writing ? "job.step.overwriting_all" : "job.step.checking_files",
      overwrite.stop,
    );
    const copied = nameOf(backupExport.job?.vaultId ?? "");
    listJob("backup_export", backupExport.job, copied, "modal.backup.export", backupExport.stop);
    const moved = nameOf(backupMove.job?.vaultId ?? "");
    listJob("backup_move", backupMove.job, moved, "modal.backup.move", backupMove.stop);
    for (const [vaultId, work] of backupsFollowing) {
      if (work.stop === "cancel") continue;
      items.push({
        key: `backups_follow:${vaultId}`,
        label: `${nameOf(vaultId)} · ${t("vault.backups_follow.moving")}`,
        startedAt: work.startedAt,
        stoppingSince: work.stoppingSince,
        stoppable: work.stop !== "final",
        stop: () => stopBackupsFollow(vaultId),
      });
    }
    listJob(
      "data_folder_export",
      dataFolderExport.job,
      t("modal.data_folder.title"),
      "modal.data_folder_export.action",
      dataFolderExport.stop,
    );
    // A normal quit waits for the running delete; the quit's Close now leaves
    // it where it is, and Continue finishes it later.
    if (runningDelete) {
      const status =
        runningDelete.kind === "vault" ? "vault.status.deleting" : "vault.status.deleting_backups";
      items.push({
        key: `delete:${runningDelete.id}`,
        label: `${runningDelete.displayName} · ${t(status)}`,
        startedAt: runningDelete.startedAt,
        stoppingSince: null,
        stoppable: false,
        stop: () => {},
      });
    }
    for (const vaultId of fileManagerImportVaultIds) {
      items.push({
        key: `import:${vaultId}`,
        label: t("quit.work.files_importing", { name: nameOf(vaultId) }),
        startedAt: null,
        stoppingSince: null,
        stoppable: true,
        stop: () => cancelImports(vaultId),
      });
    }
    publishRunningWork({ items, closing: closingCount });
  }, [
    overwrite.job,
    overwrite.stop,
    backupExport.job,
    backupExport.stop,
    backupMove.job,
    backupMove.stop,
    backupsFollowing,
    stopBackupsFollow,
    cancelImports,
    closingCount,
    dataFolderExport.job,
    dataFolderExport.stop,
    deletePipeline,
    fileManagerImportVaultIds,
    runningDelete,
    pipelineListStatus,
    stopRowWork,
    t,
    vaults,
  ]);
  const dataFolderExportCanStart = dataFolderCanExport(vaults, pipelineListStatus);
  const canDeleteInUseDataFolder = dataFolderCanDeleteInUse(vaults, pipelineListStatus, {
    dataFolderExporting: dataFolderExport.job !== null,
    dataFolderDeleting: dataFolderDelete.busy,
    fileManagerImporting: fileManagerImportVaultIds.length > 0,
    deleteQueueBusy: deletes.running !== null || deletes.waiting.length > 0,
  });
  rowControlsRef.current = new Map(
    vaults.map((vault) => [vault.id, vaultRowControls(vault, pipelineListStatus)]),
  );

  const recordVaultHiddenIfNeeded = useCallback(
    (wasHidden: boolean | undefined, isHidden: boolean | undefined) => {
      if (!shouldRecordVaultHidden(wasHidden, isHidden)) return;
      void logService.recordVaultHidden().catch(() => {
        /* Logging must never block hide. */
      });
    },
    [logService],
  );

  /** The vault a create listed was not made: its row and the group it would join go. */
  const dropCreatePlaceholder = useCallback(
    (vaultId: string) => {
      const pendingEffect = pendingCreateGroupsRef.current.get(vaultId);
      pendingCreatesRef.current.delete(vaultId);
      pendingCreateGroupsRef.current.delete(vaultId);
      removeVault(vaultId);
      if (pendingEffect) {
        setGroups((current) => rollbackPendingCreateGroupEffect(current, pendingEffect));
      }
    },
    [removeVault, setGroups],
  );

  /** Run the create of a vault whose row is listed. */
  const runCreate = useCallback(
    ({ result, passwords, answers }: AskedCreate) => {
      const welcome = buildVaultWelcomeFiles(result, { t, locale });
      const importPackage = createVaultImportPackage(result, passwords.archive);
      lifecycle.startCreatePipeline(
        result.vaultId,
        (job) =>
          vaultService.createVault(
            {
              password: passwords.vault,
              kdf: result.kdf,
              settings: result.settings,
              importPackage: importPackage && { ...importPackage, ...answers },
              welcome,
            },
            job,
          ),
        {
          onComplete: (ending) => {
            void reloadSettings().catch((error: unknown) =>
              showError(error, "toast.refresh_failed"),
            );
            const leftOut = leftOutReport(result.displayName, ending);
            if (leftOut) setLeftOutImports((waiting) => [...waiting, leftOut]);
            if (ending.removed) {
              dropCreatePlaceholder(result.vaultId);
              reloadVaults();
              return;
            }
            touchSessionWrite(result.vaultId);
            recordVaultHiddenIfNeeded(false, result.settings.vault.hidden);
            void (async () => {
              const assignment = result.groupAssignment;
              if (assignment.kind !== "none") {
                const generation = ++groupsMutateGenRef.current;
                try {
                  const pendingEffect = pendingCreateGroupsRef.current.get(result.vaultId);
                  if (assignment.kind === "create") {
                    const existingIds = groupsRef.current
                      .map((g) => g.id)
                      .filter(
                        (id) => pendingEffect?.kind !== "create" || id !== pendingEffect.group.id,
                      );
                    const id =
                      pendingCreateGroupId(pendingEffect, assignment, existingIds) ??
                      displayNameToGroupId(assignment.displayName, existingIds);
                    await vaultGroupService.create({
                      id,
                      displayName: assignment.displayName,
                      vaults: [result.vaultId],
                    });
                  } else {
                    const target = groupsRef.current.find((g) => g.id === assignment.groupId);
                    if (!target) {
                      throw new RpcError(
                        VAULT_ERROR_CODES.GROUP_NOT_FOUND,
                        `group not found: ${assignment.groupId}`,
                      );
                    }
                    await vaultGroupService.update({
                      id: assignment.groupId,
                      vaults: [
                        ...target.vaults.filter((id) => id !== result.vaultId),
                        result.vaultId,
                      ],
                    });
                  }
                  if (groupsMutateGenRef.current === generation) {
                    pendingCreateGroupsRef.current.delete(result.vaultId);
                    const listed = await vaultGroupService.list();
                    if (groupsMutateGenRef.current === generation) {
                      applyGroupListResult(listed);
                    }
                  }
                } catch (error) {
                  if (groupsMutateGenRef.current === generation) {
                    showError(error, "error.unexpected");
                    try {
                      await reloadGroups();
                    } catch {
                      // Keep the original group-assign error for the toast.
                    }
                  }
                }
              }

              try {
                const fetchStartedAt = Date.now();
                const list = await vaultService.listVaults();
                applyVaultList(list, fetchStartedAt);
                if (list.vaults.some((row) => row.id === result.vaultId)) {
                  pendingCreatesRef.current.delete(result.vaultId);
                  pendingCreateGroupsRef.current.delete(result.vaultId);
                }
              } catch (error) {
                showError(error, "toast.refresh_failed");
              }
            })();
          },
          // Core keeps the files a failure got in (Import not finished), and
          // a stopped import it could not seal in recovery: its list says.
          onRemoved: () => {
            dropCreatePlaceholder(result.vaultId);
            reloadVaults();
          },
          asks: (error) => {
            const question = importQuestion(error, result.displayName, result.importFileName ?? "");
            if (!question) return false;
            // With nothing left to import, the window only closes: no password is kept.
            if (importBlockedCopy(question).proceed) {
              askedRetriesRef.current.set(result.vaultId, {
                result,
                passwords,
                answers: { ...answers, ...importAnswer(question) },
              });
            }
            setAskedImports((waiting) => [...waiting, { ...question, vaultId: result.vaultId }]);
            return true;
          },
        },
      );
    },
    [
      applyGroupListResult,
      applyVaultList,
      dropCreatePlaceholder,
      reloadSettings,
      lifecycle,
      locale,
      recordVaultHiddenIfNeeded,
      reloadGroups,
      reloadVaults,
      showError,
      t,
      touchSessionWrite,
      vaultGroupService,
      vaultService,
    ],
  );

  const handleCreateVault = useCallback(
    (result: CreateVaultResult, passwords: CreateVaultPasswords) => {
      // Another vault being created only queues this one. The same id still in
      // flight is taken.
      if (
        vaults.some((vault) => vault.id === result.vaultId) ||
        lifecycle.pipeline.isVaultPipelineBusy(result.vaultId)
      ) {
        throw new RpcError(
          VAULT_ERROR_CODES.VAULT_ALREADY_EXISTS,
          `vault already exists: ${result.vaultId}`,
        );
      }

      const placeholder = buildCreatingVaultListItem(result);
      pendingCreatesRef.current.set(result.vaultId, placeholder);
      addVault(placeholder);

      const groupEffect = buildPendingCreateGroupEffect(
        result.groupAssignment,
        result.vaultId,
        groupsRef.current,
      );
      if (groupEffect) {
        pendingCreateGroupsRef.current.set(result.vaultId, groupEffect);
        setGroups((current) => applyPendingCreateGroupEffect(current, groupEffect));
      }
      runCreate({ result, passwords, answers: {} });
    },
    [addVault, lifecycle.pipeline, runCreate, setGroups, vaults],
  );

  /** The person answered what a create's import asked: it runs again, or its row goes. */
  const answerAskedImport = (vaultId: string, proceed: boolean) => {
    const asked = askedRetriesRef.current.get(vaultId);
    askedRetriesRef.current.delete(vaultId);
    setAskedImports((waiting) => waiting.filter((item) => item.vaultId !== vaultId));
    if (proceed && asked) runCreate(asked);
    else dropCreatePlaceholder(vaultId);
  };

  const settingsVaultId = modals.settingsVaultId;
  const setSettingsVaultId = modals.setSettingsVaultId;

  const handleVaultSettingsSaved = useCallback(
    (vaultId: string, patch: Parameters<typeof updateVaultSettings>[1]) => {
      const previous = vaults.find((vault) => vault.id === vaultId);
      updateVaultSettings(vaultId, patch);
      if (patch.id && patch.id !== vaultId && settingsVaultId === vaultId) {
        setSettingsVaultId(patch.id);
      }
      if (patch.id && patch.id !== vaultId && settings.ui.last_opened_vault.trim() === vaultId) {
        void patchSettings({ ui: { last_opened_vault: patch.id } }, { memoryOnly: true });
      }
      recordVaultHiddenIfNeeded(previous?.hidden, patch.hidden);
    },
    [
      patchSettings,
      recordVaultHiddenIfNeeded,
      setSettingsVaultId,
      settings.ui.last_opened_vault,
      settingsVaultId,
      updateVaultSettings,
      vaults,
    ],
  );

  /** A new vault would land in the data folder a copy holds. Core refuses it too. */
  const refuseCreateWhileDataFolderExports = useCallback((): boolean => {
    if (!dataFolderExportHolds) return false;
    showToast(t("error.data_folder_exporting"));
    return true;
  }, [dataFolderExportHolds, showToast, t]);

  const handleCreateVaultFromBackup = useCallback(
    (backup: VaultBackupEntry) => {
      if (!modals.backupVault) return;
      if (refuseCreateWhileDataFolderExports()) return;
      modals.setCreateVaultInitialDraft(
        createDraftFromBackup(
          backup,
          modals.backupVault.id,
          modals.backupVault.displayName,
          existingOrders,
          takenNames,
          groupIdContainingVault(groups, modals.backupVault.id),
        ),
      );
      modals.setCreateVaultInitialStep("source");
      modals.setBackupVaultId(null);
      modals.setCreateVaultOpen(true);
    },
    [existingOrders, groups, modals, refuseCreateWhileDataFolderExports, takenNames],
  );

  const openCreateVaultWithDraft = useCallback(
    (draft: ReturnType<typeof createDraftFromImportPackage>, step: "source" | null = "source") => {
      if (refuseCreateWhileDataFolderExports()) return;
      modals.setCreateVaultInitialDraft(draft);
      modals.setCreateVaultInitialStep(step);
      modals.setCreateVaultOpen(true);
    },
    [modals, refuseCreateWhileDataFolderExports],
  );

  const handleCreateFromScratch = useCallback(() => {
    openCreateVaultWithDraft(createDraftForScratchSource(existingOrders), "source");
  }, [existingOrders, openCreateVaultWithDraft]);

  const handleImportPackage = useCallback(() => {
    openCreateVaultWithDraft(createDraftForImportSource(existingOrders), "source");
  }, [existingOrders, openCreateVaultWithDraft]);

  const handleDroppedImportPackage = useCallback(
    (source: VaultListDropSource) => {
      if (!source.absolutePath) {
        showToast(t("vault.create.error.import_file_missing"));
        openCreateVaultWithDraft(createDraftForImportSource(existingOrders), "source");
        return;
      }
      openCreateVaultWithDraft(
        createDraftFromImportPackage(source.fileName, existingOrders, {
          filePath: source.absolutePath,
          shape: source.shape,
        }),
        "source",
      );
    },
    [existingOrders, openCreateVaultWithDraft, showToast, t],
  );

  /** A window is over the list: a file dropped there must not open the create wizard. */
  const blockingUiOpen = Boolean(
    modals.createVaultOpen ||
    modals.groupsOpen ||
    modals.settingsGroupId ||
    modals.deleteGroupId ||
    modals.appSettingsOpen ||
    modals.dataFolderOpen ||
    modals.logsOpen ||
    modals.helpOpen ||
    modals.appInfoOpen ||
    modals.vaultInfoVaultId ||
    modals.backupVaultId ||
    modals.exportVaultId ||
    modals.settingsVaultId ||
    modals.deleteVaultId ||
    modals.resetWorkspaceVaultId ||
    modals.lifecycleRequest ||
    modals.recoveryVaultId ||
    importIntoVaultId ||
    askedImport ||
    refusedImportInto ||
    leftOutImports.length > 0 ||
    deleteNowAsk ||
    lifecycle.closePrompt ||
    fileManagerMaximized,
  );

  const importDrop = useVaultImportDrop({
    enabled: !blockingUiOpen && !overwrite.open,
    onAcceptImportPackage: handleDroppedImportPackage,
  });

  /** The vault's folder is gone: drop its row, its place in a group, and its windows. */
  function forgetDeletedVault(vaultId: string) {
    void reloadSettings().catch((error: unknown) => showError(error, "toast.refresh_failed"));
    lifecycle.handleVaultDelete(vaultId);
    removeVault(vaultId);
    void reloadGroups().catch((error: unknown) => showError(error, "toast.refresh_failed"));
    if (modals.settingsVaultId === vaultId) {
      modals.setSettingsVaultId(null);
      modals.setSettingsArea(null);
    }
    if (modals.backupVaultId === vaultId) modals.setBackupVaultId(null);
    if (modals.vaultInfoVaultId === vaultId) modals.setVaultInfoVaultId(null);
    if (modals.deleteVaultId === vaultId) modals.setDeleteVaultId(null);
    if (modals.resetWorkspaceVaultId === vaultId) modals.setResetWorkspaceVaultId(null);
    if (modals.lifecycleRequest?.vaultId === vaultId) modals.setLifecycleRequest(null);
    if (modals.recoveryVaultId === vaultId) modals.setRecoveryVaultId(null);
  }

  /**
   * Put a delete of `vaultId` in the queue, or Continue one that did not
   * finish, which keeps the mode and the outside-backups choice it began
   * with. `now` removes the files with no overwrite. False when it cannot
   * join; the reason is a toast. Once the quit started the queue takes
   * nothing more, and the quit's own window is on screen.
   */
  const enqueueVaultDelete = useCallback(
    (vaultId: string, request: VaultDeleteRequest, now: boolean): boolean => {
      const target = vaults.find((vault) => vault.id === vaultId);
      if (!target) return false;
      if (!vaultService.canDeleteVault) {
        showError(new RpcError("not_implemented", "Vault delete is not implemented"));
        return false;
      }
      if (!isVaultDeleteUnfinished(target, pipelineListStatus)) {
        if (lifecycle.pipeline.isVaultPipelineBusy(vaultId)) {
          showToast(t("toast.pipeline_busy"));
          return false;
        }
        // A vault whose own delete or backups' delete is in the queue reads `busy`.
        const hold = vaultDeleteHold(target, pipelineListStatus);
        if (hold) {
          showToast(t(VAULT_DELETE_HOLD_I18N_KEY[hold]));
          return false;
        }
      }
      const behind = runningDelete !== null || waitingDeletes.length > 0;
      const queued = enqueueDelete({
        kind: "vault",
        vaultId,
        displayName: target.displayName,
        mode: request.mode,
        outsideBackups: request.outsideBackups,
        now,
      });
      if (queued && behind) {
        showToast(t("toast.delete_queued", { name: target.displayName }));
      }
      return queued;
    },
    [
      enqueueDelete,
      lifecycle,
      pipelineListStatus,
      runningDelete,
      showError,
      showToast,
      t,
      vaultService,
      vaults,
      waitingDeletes,
    ],
  );

  /**
   * Put a delete of backups of `vault` in the queue. A delete waiting behind
   * another shows in the Backups window's footer, which says so.
   */
  const enqueueBackupDelete = useCallback(
    (vault: VaultListItem, keys: readonly string[], mode: DeleteMode, now: boolean): boolean => {
      if (!vaultEditAllowed("action.delete_backups", vault, pipelineListStatus)) return false;
      return enqueueDelete({
        kind: "backups",
        vaultId: vault.id,
        displayName: vault.displayName,
        keys: [...keys],
        mode,
        now,
      });
    },
    [enqueueDelete, pipelineListStatus],
  );

  /** The row's Continue for a delete of the vault that did not finish, or its Delete now ask. */
  const handleDeleteWork = useCallback(
    (vault: VaultListItem, now: boolean) => {
      if (now) {
        setDeleteNowAsk(vault.id);
        return;
      }
      enqueueVaultDelete(
        vault.id,
        { mode: vault.deleteMode ?? DEFAULT_DELETE_MODE, outsideBackups: false },
        false,
      );
    },
    [enqueueVaultDelete],
  );

  /**
   * End a running vault delete early or continue an unfinished one without overwriting.
   */
  const confirmDeleteNow = useCallback(() => {
    const ask = deleteNowAsk;
    setDeleteNowAsk(null);
    if (!ask) return;
    if (runningDelete?.kind === "vault" && runningDelete.vaultId === ask) {
      deleteNowRunning();
      return;
    }
    const vault = vaults.find((one) => one.id === ask);
    if (vault && isVaultDeleteUnfinished(vault, pipelineListStatus)) {
      enqueueVaultDelete(
        vault.id,
        { mode: vault.deleteMode ?? DEFAULT_DELETE_MODE, outsideBackups: false },
        true,
      );
    }
  }, [
    deleteNowAsk,
    deleteNowRunning,
    enqueueVaultDelete,
    pipelineListStatus,
    runningDelete,
    vaults,
  ]);

  const handleCreateGroup = useCallback(
    async (displayName: string, groupedVaultIds: string[] = [], hidden = false) => {
      const generation = ++groupsMutateGenRef.current;
      const existingIds = groupsRef.current.map((g) => g.id);
      const id = displayNameToGroupId(displayName, existingIds);
      await vaultGroupService.create({
        id,
        displayName,
        vaults: [...groupedVaultIds],
        hidden,
      });
      if (groupsMutateGenRef.current !== generation) return;
      const listed = await vaultGroupService.list();
      if (groupsMutateGenRef.current !== generation) return;
      applyGroupListResult(listed);
    },
    [applyGroupListResult, vaultGroupService],
  );

  const handleSaveGroup = useCallback(
    async (patch: {
      displayName: string;
      order: number;
      vaults: string[];
      vaultSort: GroupedVaultSortMode;
      vaultSortDirection: VaultListSortDirection;
      hidden: boolean;
    }) => {
      if (!modals.settingsGroup) return;
      const generation = ++groupsMutateGenRef.current;
      await vaultGroupService.update({
        id: modals.settingsGroup.id,
        displayName: patch.displayName,
        order: patch.order,
        vaults: patch.vaults,
        vaultSort: patch.vaultSort,
        vaultSortDirection: patch.vaultSortDirection,
        hidden: patch.hidden,
      });
      if (groupsMutateGenRef.current !== generation) return;
      const listed = await vaultGroupService.list();
      if (groupsMutateGenRef.current !== generation) return;
      applyGroupListResult(listed);
    },
    [applyGroupListResult, modals.settingsGroup, vaultGroupService],
  );

  const handleDeleteGroup = useCallback(async () => {
    if (!modals.deleteGroup) return;
    const generation = ++groupsMutateGenRef.current;
    await vaultGroupService.delete(modals.deleteGroup.id);
    if (groupsMutateGenRef.current !== generation) return;
    const listed = await vaultGroupService.list();
    if (groupsMutateGenRef.current !== generation) return;
    applyGroupListResult(listed);
  }, [applyGroupListResult, modals.deleteGroup, vaultGroupService]);

  /** A group window stopped waiting: the list its call reads late is not applied. */
  const dropLateGroupList = useCallback(() => {
    groupsMutateGenRef.current += 1;
  }, []);

  const handleToggleGroupCollapsed = useCallback(
    (groupId: string) => {
      const current = groups.find((g) => g.id === groupId);
      if (!current) return;
      const nextCollapsed = !current.collapsed;
      const generation = (groupCollapsedGenRef.current.get(groupId) ?? 0) + 1;
      groupCollapsedGenRef.current.set(groupId, generation);
      setGroupCollapsed(groupId, nextCollapsed);
      // Only patch collapsed — full upsert would overwrite the group's local/persisted vaults
      // if the service response were stale (must not wipe in-group order).
      void vaultGroupService.setCollapsed(groupId, nextCollapsed).catch((error) => {
        if (groupCollapsedGenRef.current.get(groupId) !== generation) return;
        const mutateGen = ++groupsMutateGenRef.current;
        showError(error, "error.unexpected");
        void vaultGroupService
          .list()
          .then((listed) => {
            if (groupCollapsedGenRef.current.get(groupId) !== generation) return;
            if (groupsMutateGenRef.current !== mutateGen) return;
            applyGroupListResult(listed);
          })
          .catch((listError) => {
            if (groupCollapsedGenRef.current.get(groupId) !== generation) return;
            if (groupsMutateGenRef.current !== mutateGen) return;
            showError(listError, "error.unexpected");
          });
      });
    },
    [applyGroupListResult, groups, setGroupCollapsed, showError, vaultGroupService],
  );

  const handleVaultGroupAssignmentChange = useCallback(
    async (vaultId: string, groupId: string | null) => {
      const currentGroups = groupsRef.current;
      const currentGroup = currentGroups.find((g) => g.vaults.includes(vaultId)) ?? null;
      if ((currentGroup?.id ?? null) === groupId) return;
      const generation = ++groupsMutateGenRef.current;

      try {
        if (groupId) {
          const target = currentGroups.find((g) => g.id === groupId);
          if (!target) {
            throw new RpcError(VAULT_ERROR_CODES.GROUP_NOT_FOUND, `group not found: ${groupId}`);
          }
          await vaultGroupService.update({
            id: groupId,
            vaults: [...target.vaults.filter((id) => id !== vaultId), vaultId],
          });
        } else if (currentGroup) {
          await vaultGroupService.update({
            id: currentGroup.id,
            vaults: currentGroup.vaults.filter((id) => id !== vaultId),
          });
        }
        if (groupsMutateGenRef.current !== generation) return;
        const listed = await vaultGroupService.list();
        if (groupsMutateGenRef.current !== generation) return;
        applyGroupListResult(listed);
      } catch (error) {
        if (groupsMutateGenRef.current === generation) {
          try {
            await reloadGroups();
          } catch {
            // Keep the original error for the modal.
          }
        }
        throw error;
      }
    },
    [applyGroupListResult, reloadGroups, vaultGroupService],
  );

  const openSettings = (vaultId: string, area: VaultSettingsAreaId) => {
    // One change of each kind at a time: another vault's screen waits.
    if (area === "password" && passwordJob && passwordJob.vaultId !== vaultId) {
      showToast(t("vault.password_change.busy"));
      return;
    }
    if (area === "kdf" && kdfJob && kdfJob.vaultId !== vaultId) {
      showToast(t("vault.change_kdf.busy"));
      return;
    }
    if (area === "storage" && storageJob && storageJob.vaultId !== vaultId) {
      showToast(t("vault.change_storage.busy"));
      return;
    }
    modals.setSettingsVaultId(vaultId);
    modals.setSettingsArea(area);
  };

  // The backup a close writes for the vault whose Backups window is open: a
  // close's, with its Close now, or the close an import into it ends with.
  const backupsVaultId = modals.backupVault?.id;
  const closeBackupShown =
    closeBackup !== null && closeBackup.vaultId === backupsVaultId
      ? {
          ...closeBackup,
          stoppingSince:
            lifecycle.backupStop?.id === closeBackup.vaultId
              ? lifecycle.backupStop.at
              : (lifecycle.closeNowAskedAt.get(closeBackup.vaultId) ?? null),
        }
      : null;
  const importCloseBackupShown =
    importInto.closeBackup !== null && importInto.closeBackup.vaultId === backupsVaultId
      ? importInto.closeBackup
      : null;

  return {
    overwrite,
    isReady: isReady && daemonReady,
    openFromVault,
    header: {
      onOverwrite: overwrite.show,
      onRefresh: () => {
        void refresh();
      },
      isRefreshing,
      onOpenAppSettings: () => {
        if (!modals.setAppSettingsOpen(true)) {
          showToast(
            t(
              modals.groupsDirty
                ? "toast.groups_surface_blocked_dirty"
                : "toast.data_folder_blocked_dirty",
            ),
          );
        }
      },
      onOpenGroups: () => {
        if (!modals.setGroupsOpen(true)) {
          showToast(
            t(
              modals.dataFolderDirty
                ? "toast.data_folder_blocked_dirty"
                : "toast.settings_surface_blocked_dirty",
            ),
          );
        }
      },
      onOpenDataFolder: () => {
        if (!modals.setDataFolderOpen(true)) {
          showToast(
            t(
              modals.groupsDirty
                ? "toast.groups_surface_blocked_dirty"
                : "toast.settings_surface_blocked_dirty",
            ),
          );
        }
      },
      showCloseAllVaults:
        visibleVaults.filter((vault) => resolveVaultDisplayStatus(vault) === "open").length > 1,
      onCloseAllVaults: () => {
        lifecycle.closeAllOpenVaults();
      },
      onViewLogs: () => modals.setLogsOpen(true),
      onOpenHelp: () => modals.setHelpOpen(true),
      onOpenAppInfo: () => modals.setAppInfoOpen(true),
    },
    list: {
      vaults,
      groups,
      groupsUnavailable,
      lettersLost,
      displayRows: listRows,
      sort,
      onSortChange: handleSortChange,
      viewMode,
      onViewModeChange: handleViewModeChange,
      search: listSearch,
      onSearchChange: setListSearch,
      onNewVault: () => {
        openCreateVaultWithDraft(createDraftForScratchSource(existingOrders), "source");
      },
      pipelineListStatus,
      searchNoMatches,
      canReorder,
      vaultListShowDrag,
      vaultListAllowDragIntoGroup,
      draggingId,
      dragOverId,
      dragPointer,
      pointerDrag,
      onCreateFromScratch: handleCreateFromScratch,
      onImportPackage: handleImportPackage,
      onOpenBackups: modals.setBackupVaultId,
      onOpenVaultInfo: modals.setVaultInfoVaultId,
      onOpenSettings: openSettings,
      onOpenDelete: modals.setDeleteVaultId,
      onOpenResetWorkspace: modals.setResetWorkspaceVaultId,
      onOpenGroupSettings: modals.setSettingsGroupId,
      onOpenGroupDelete: modals.setDeleteGroupId,
      onToggleGroupCollapsed: handleToggleGroupCollapsed,
      onExportVault: (vault: VaultListItem) => {
        if (dataFolderExportHolds) {
          showToast(t("error.data_folder_exporting"));
          return;
        }
        lifecycle.handleExportVault(vault);
      },
      onOpenImportInto: (vaultId: string) => {
        importInto.clearFailure();
        setImportIntoVaultId(vaultId);
      },
      onLockVault: lifecycle.handleLockVault,
      onUnlockVault: lifecycle.handleUnlockVault,
      onCloseNow: lifecycle.handleCloseNow,
      onStopWork: (vault: VaultListItem) => stopRowWork(vault.id),
      onDeleteWork: handleDeleteWork,
      onStopBackupsFollow: stopBackupsFollow,
      deleteNow: {
        open: deleteNowAsk !== null,
        subject: "vault" as const,
        contextTitle: vaults.find((vault) => vault.id === deleteNowAsk)?.displayName,
        onCancel: () => setDeleteNowAsk(null),
        onConfirm: confirmDeleteNow,
      },
      onPlainRecordRetry: () => void refresh(),
      onPlainRecordForget: (vault: VaultListItem, forget: PlainRecordForget) => {
        void lifecycleService
          .forgetPlainRecord(vault.id, forget)
          .then(() => refresh())
          .catch((error: unknown) => showError(error, "toast.plain_record_forget_failed"));
      },
    },
    importDrop,
    lifecycle: {
      lifecycleVault: modals.lifecycleVault,
      lifecycleOpen: modals.lifecycleRequest !== null,
      lifecycleSubmitting: lifecycle.credentialBusy,
      lifecyclePipelineStep:
        lifecycle.pipeline.run && lifecycle.pipeline.run.vaultId === modals.lifecycleVault?.id
          ? lifecycle.pipeline.run.activeStep
          : 0,
      lifecycleWork: modals.lifecycleVault
        ? (pipelineListStatus.rowWork.get(modals.lifecycleVault.id) ?? null)
        : null,
      lifecycleVerifyError: lifecycle.credentialError,
      lifecycleFieldPassword: lifecycle.credentialFieldPassword,
      lifecycleDestination: modals.lifecycleRequest?.destination ?? null,
      onLifecycleClose: () => {
        lifecycle.abandonCredentialVerify();
        modals.setLifecycleRequest(null);
      },
      onLifecycleConfirm: lifecycle.handleLifecycleConfirm,
      onLifecycleStop: () => {
        if (modals.lifecycleVault) lifecycle.stopVaultWork(modals.lifecycleVault.id);
      },
      onLifecycleRebuild: (password: string) => {
        const vault = modals.lifecycleVault;
        if (!vault) return;
        if (!rebuild.rebuild(vault.id, password)) {
          showToast(t("toast.vault_rebuild_busy"));
          return;
        }
        // The list owns the rebuild: the row shows it, and the window closes.
        lifecycle.abandonCredentialVerify();
        modals.setLifecycleRequest(null);
      },
      recoveryVault: modals.recoveryVault,
      recoveryOpen: modals.recoveryVaultId !== null,
      onRecoveryClose: () => modals.setRecoveryVaultId(null),
      onRecoveryAction: lifecycle.handleRecoveryAction,
      onRecoveryFinishPasswordChange: () => {
        const vaultId = modals.recoveryVaultId;
        if (!vaultId) return;
        modals.setRecoveryVaultId(null);
        openSettings(vaultId, "password");
      },
      onRecoveryDelete: () => {
        const vaultId = modals.recoveryVaultId;
        if (!vaultId) return;
        modals.setRecoveryVaultId(null);
        modals.setDeleteVaultId(vaultId);
      },
      recoveryLeftover: lifecycle.recoveryLeftover,
      placeOpen: lifecycle.placeOpen,
      placeVaultName: lifecycle.placeVaultName,
      placeAppChoices: lifecycle.placeAppChoices,
      placeAppUnlocked: lifecycle.placeAppUnlocked,
      placeVaultUnlocked: lifecycle.placeVaultUnlocked,
      placeSubmitting: lifecycle.placeSubmitting,
      onPlaceClose: lifecycle.onPlaceClose,
      onPlaceContinue: lifecycle.onPlaceContinue,
      plainFolders: lifecycle.plainFolders,
      driverPromptVaultName: lifecycle.driverPromptVaultName,
      driverKind: lifecycle.driverKind,
      driverInstalling: lifecycle.driverInstalling,
      onDriverInstall: lifecycle.onDriverInstall,
      onDriverDismiss: lifecycle.onDriverDismiss,
      folderConfirmPrompt: lifecycle.folderConfirmPrompt,
      folderConfirmVaultName: lifecycle.folderConfirmVaultName,
      folderConfirmBusy: lifecycle.folderConfirmBusy,
      onFolderConfirmApprove: lifecycle.onFolderConfirmApprove,
      onFolderConfirmReject: lifecycle.onFolderConfirmReject,
      closePrompt: lifecycle.closePrompt,
      closePromptVaultName: lifecycle.closePromptVaultName,
      closePromptSaving: lifecycle.closePromptSaving,
      closePromptError: lifecycle.closePromptError,
      onClosePromptCancel: lifecycle.cancelClosePrompt,
      onClosePromptDiscard: lifecycle.confirmClosePromptDiscard,
      onClosePromptSave: lifecycle.confirmClosePromptSave,
      onClosePromptSaveTimeout: lifecycle.timeoutClosePromptSave,
      onClosePromptCancelImport: lifecycle.confirmClosePromptCancelImport,
      closeNowVault: lifecycle.closeNowVault,
      closeNowUnsaved: lifecycle.closeNowUnsaved,
      closeNowAsks: lifecycle.closeNowAsks,
      onCloseNowCancel: lifecycle.cancelCloseNow,
      onCloseNowConfirm: lifecycle.confirmCloseNow,
    },
    toast: {
      toast: toastState,
      onDismiss: dismissToast,
    },
    importBlocked: {
      report: importBlockedReport,
      onProceed: () => {
        if (askedImport) {
          answerAskedImport(askedImport.vaultId, true);
          return;
        }
        const leaveOut = importIntoLeaveOutRef.current;
        importIntoLeaveOutRef.current = null;
        setRefusedImportInto(null);
        if (leaveOut && !leaveOut()) showToast(t("toast.import_into_busy"));
      },
      onClose: () => {
        if (askedImport) {
          answerAskedImport(askedImport.vaultId, false);
          return;
        }
        if (refusedImportInto) {
          importIntoLeaveOutRef.current = null;
          setRefusedImportInto(null);
          return;
        }
        setLeftOutImports((waiting) => waiting.slice(1));
      },
    },
    backups: {
      vault: modals.backupVault,
      open: modals.backupVaultId !== null,
      canSaveNow:
        modals.backupVault !== null &&
        vaultCanSaveBackupNow(modals.backupVault, pipelineListStatus),
      saveJob: backupWriteJob,
      closeBackup: closeBackupShown ?? importCloseBackupShown,
      onStopSave: backupWriteJob?.queued
        ? () => backupJob.cancel(backupWriteJob.id)
        : backupJob.stop,
      onStopCloseBackup: () => {
        if (closeBackupShown) lifecycle.hurryRunningClose(closeBackupShown.vaultId, true);
        else if (importCloseBackupShown) importInto.stopBackup();
      },
      changeBackup:
        changeBackup !== null && changeBackup.vaultId === modals.backupVault?.id
          ? changeBackup
          : null,
      onStopChangeBackup: passwordChange.skipBackup,
      onSaveNow: () => {
        const vault = modals.backupVault;
        if (!vault) return;
        if (!vaultCanSaveBackupNow(vault, pipelineListStatus)) return;
        backupJob.start(vault.id);
      },
      listRefreshToken: backupListRefresh,
      onClose: () => modals.setBackupVaultId(null),
      onCreateVaultFromBackup: handleCreateVaultFromBackup,
      exportFolder: backupExportFolder,
      exportJob: backupExport.job,
      onExport: (keys: readonly string[], destDir: string) => {
        const vault = modals.backupVault;
        if (vault) backupExport.start(vault.id, keys, destDir);
      },
      onExportBusy: () => showToast(t("toast.backup_export_busy")),
      onStopExport: backupExport.stop,
      moveJob: backupMove.job,
      onMove: (keys: readonly string[], destDir: string) => {
        const vault = modals.backupVault;
        if (vault && !backupMove.start(vault.id, keys, destDir)) {
          showToast(t("toast.backup_move_busy"));
        }
      },
      onStopMove: backupMove.stop,
      deleteAllowed:
        modals.backupVault !== null &&
        vaultEditAllowed("action.delete_backups", modals.backupVault, pipelineListStatus),
      deleteQueue: deletes,
      onDelete: (keys: readonly string[], mode: DeleteMode, now: boolean) =>
        modals.backupVault !== null && enqueueBackupDelete(modals.backupVault, keys, mode, now),
      onCancelDelete: cancelDelete,
      onDeleteNow: deleteNowRunning,
    },
    importInto: {
      vault: vaults.find((vault) => vault.id === importIntoVaultId) ?? null,
      asideForQuestion: importBlockedReport !== null,
      job: importIntoJob,
      failure: windowFailure(importInto.failure, importIntoVaultId, (error) => ({
        key: desktopErrorI18nKey(error, "error.unexpected"),
        message: importIntoErrorText(error),
      })),
      onClearFailure: importInto.clearFailure,
      onClose: () => setImportIntoVaultId(null),
      onImport: startImportInto,
      onStop: importInto.stop,
    },
    exportVault: {
      vault: modals.exportVault,
      open: modals.exportVaultId !== null,
      running: exportRun,
      failure: windowFailure(lifecycle.exportFailure, modals.exportVaultId, (error) => ({
        key: desktopErrorI18nKey(error, "vault.export.failed"),
        message: errorText(error, "vault.export.failed"),
      })),
      onClearFailure: lifecycle.clearExportFailure,
      folders: exportFolders,
      onClose: () => modals.setExportVaultId(null),
      onConfirm: lifecycle.handleConfirmExportVault,
      onStop: lifecycle.handleStopExportVault,
    },
    settings: {
      vault: modals.settingsVault,
      area: modals.settingsArea,
      open: modals.settingsVaultId !== null && modals.settingsArea !== null,
      onClose: closeSettings,
      onVaultSettingsSaved: handleVaultSettingsSaved,
      onRenamed: followBackups,
      onPersistBusyChange: (vaultIds: readonly string[] | null) => {
        settingsPersistVaultIdsRef.current = new Set(vaultIds ?? []);
      },
      onNotice: showToast,
      passwordJob,
      passwordOutcome,
      onChangePassword: passwordChange.changePassword,
      onFinishPasswordChange: passwordChange.finish,
      onStopPasswordChange: passwordChange.stop,
      kdfJob,
      kdfOutcome,
      onChangeKdf: kdfChange.changeKdf,
      onStopKdfChange: kdfChange.stop,
      storageJob,
      storageOutcome,
      onChangeStorage: storageChange.changeStorage,
      onStopStorageChange: storageChange.stop,
      groups,
      takenNames,
      onCommitGroupAssignment: async (vaultId: string, assignment: CreateVaultGroupAssignment) => {
        if (assignment.kind === "create") {
          await handleCreateGroup(assignment.displayName, [vaultId]);
          return;
        }
        await handleVaultGroupAssignmentChange(
          vaultId,
          assignment.kind === "existing" ? assignment.groupId : null,
        );
      },
    },
    groupSettings: {
      groupId: modals.settingsGroupId,
      group: modals.settingsGroup,
      onClose: () => modals.setSettingsGroupId(null),
      onSave: handleSaveGroup,
      onNotice: showToast,
      onBusyTimeout: dropLateGroupList,
      vaults: visibleVaults,
      includeHidden: showHiddenVaults,
      groups,
    },
    groupDelete: {
      groupId: modals.deleteGroupId,
      group: modals.deleteGroup,
      onClose: () => modals.setDeleteGroupId(null),
      onDelete: handleDeleteGroup,
      onNotice: showToast,
      onBusyTimeout: dropLateGroupList,
    },
    appSettings: {
      open: modals.appSettingsOpen,
      onClose: () => {
        void modals.setAppSettingsOpen(false);
      },
      onDirtyChange: modals.setAppSettingsDirty,
      onNotice: showToast,
    },
    groupsModal: {
      open: modals.groupsOpen,
      vaults: visibleVaults,
      groups,
      includeHidden: showHiddenVaults,
      onCreateGroup: handleCreateGroup,
      onNotice: showToast,
      onBusyTimeout: dropLateGroupList,
      onClose: () => {
        void modals.setGroupsOpen(false);
      },
      onDirtyChange: modals.setGroupsDirty,
    },
    dataFolder: {
      open: modals.dataFolderOpen,
      onClose: () => {
        void modals.setDataFolderOpen(false);
      },
      onDirtyChange: modals.setDataFolderDirty,
      canDeleteInUse: canDeleteInUseDataFolder,
      exportControls: dataFolderExportService
        ? {
            canStart: dataFolderExportCanStart,
            job: dataFolderExport.job,
            failure: dataFolderExport.failure,
            clearFailure: dataFolderExport.clearFailure,
            onStart: (
              target: DataFolderExportTarget,
              destDir: string,
              name: string,
              include: DataFolderExportInclude,
            ) =>
              (!target.inUse || dataFolderExportCanStart) &&
              dataFolderExport.start(target, destDir, name, include),
            onStop: dataFolderExport.stop,
          }
        : undefined,
    },
    logs: {
      open: modals.logsOpen,
      onClose: () => modals.setLogsOpen(false),
    },
    help: {
      open: modals.helpOpen,
      onClose: () => modals.setHelpOpen(false),
    },
    appInfo: {
      open: modals.appInfoOpen,
      onClose: () => modals.setAppInfoOpen(false),
    },
    vaultInfo: {
      vault: modals.vaultInfoVault,
      open: modals.vaultInfoVaultId !== null,
      onClose: () => modals.setVaultInfoVaultId(null),
    },
    deleteVault: {
      vault: modals.deleteVault,
      queue: deletes,
      onClose: () => modals.setDeleteVaultId(null),
      onDelete: (vaultId: string, request: VaultDeleteRequest) =>
        enqueueVaultDelete(vaultId, request, false),
      onCancel: cancelDelete,
    },
    resetWorkspace: {
      vault: modals.resetWorkspaceVault,
      onClose: () => modals.setResetWorkspaceVaultId(null),
      onReset: () => {
        modals.setResetWorkspaceVaultId(null);
        showToast(t("toast.workspace_reset"));
      },
    },
    createVault: {
      open: modals.createVaultOpen,
      takenNames,
      existingOrders,
      groups,
      groupsUnavailable: groupsUnavailable !== null,
      initialDraft: modals.createVaultInitialDraft,
      initialStep: modals.createVaultInitialStep,
      onClose: modals.closeCreateVault,
      onCreate: handleCreateVault,
    },
  };
}
