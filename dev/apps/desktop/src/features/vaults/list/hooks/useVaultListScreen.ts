import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  useBackupService,
  useDataFolderService,
  useJobService,
  useVaultGroupService,
  useLogService,
  useVaultLifecycleService,
  useVaultSecurityService,
  useVaultService,
} from "@/platform/services";
import { useAppSettingsContext } from "@/features/system/settings";
import { useAppRefresh } from "@/features/system/refresh";
import type { CreateVaultGroupAssignment, CreateVaultResult } from "@upriv/shared";
import {
  APP_SETTINGS_ERROR_I18N_KEYS,
  DEFAULT_DELETE_MODE,
  RpcError,
  VAULT_ERROR_CODES,
  VAULT_LIST_SEARCH_PERSIST_MS,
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
  dataFolderCanExport,
  errorOnPasswordField,
  importedIntoText,
  importSpaceShortText,
  unfinishedVaultsRemovedText,
  fileNameOfPath,
  vaultCanSaveBackupNow,
  vaultConfigEditAllowed,
  vaultDeleteHold,
  isVaultDeleteUnfinished,
  resolveVaultListStatus,
  vaultRowControls,
  vaultRebuiltToast,
  vaultRowJobWork,
  vaultStatusLabelKey,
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
  normalizeVaultListSearch,
  shouldBumpVaultRootEpoch,
  isVaultRootGoneError,
  switchesMessage,
  shouldRecordVaultHidden,
  vaultIdsInHiddenGroups,
  vaultIdsUnhiddenByGroups,
  type DeleteMode,
  type KeyCopies,
  type VaultBackupEntry,
  type VaultDeleteRequest,
  type GroupedVaultSortMode,
  type PendingCreateGroupEffect,
  type VaultExportRun,
  type ImportBlockedReport,
  type ImportIntoChoice,
  type ImportIntoRetry,
  leftOutReport,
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
  useDataFolderExportJob,
  useFileManagerSelector,
  useImportIntoJob,
  useOperationLimit,
  usePasswordChangeJob,
  useOrphanedVaultJobs,
  useRefreshWhileImporting,
  useStorageChangeJob,
  useUnfinishedSweep,
  useUnlockRamChangeJob,
  useVaultBackupJob,
  useDeleteQueue,
  useVaultRebuildJob,
  type PasswordChangeOutcome,
  type StorageChangeOutcome,
  type UnlockRamChangeOutcome,
} from "@upriv/shared/react";
import { desktopErrorI18nKey } from "@/lib/errorMessages";
import { useDaemonReady } from "@/lib/useDaemonReady";
import { publishRunningWork, type RunningWorkItem } from "@/lib/runningWork";
import type { DeleteNowSubject } from "@/components/DeleteNowModal";
import { useQuitCloseProgress } from "./useQuitCloseProgress";
import { useVaultListState } from "./useVaultListState";
import { useVaultListModals } from "./useVaultListModals";
import { useVaultImportDrop } from "./useVaultImportDrop";
import { useExportFolder } from "@/hooks/useExportFolder";
import { useVaultExportFolders } from "./useVaultExportFolders";
import type { VaultListDropSource } from "../lib/vaultImportDrop";

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

export function useVaultListScreen() {
  const { t, locale } = useTranslation();
  const vaultService = useVaultService();
  const vaultGroupService = useVaultGroupService();
  const logService = useLogService();
  const { openFromVault, syncWithVaultList, cancelImports, refreshAll } = useFileManager();
  const fileManagerMaximized = useFileManagerSelector((state) => state.maximizedVaultId !== null);
  /** Vaults whose file manager is importing files; the quit overlay lists them. */
  const fileManagerImportVaultIds = useFileManagerSelector(
    (state) =>
      Object.values(state.entries)
        .filter((entry) => entry.importInFlight)
        .map((entry) => entry.vaultId),
    sameIds,
  );
  const {
    settings,
    patchSettings,
    showHiddenVaultsSession,
    reportVaultRootIntegrityFailure,
    settingsOnDisk,
    vaultRootEpoch,
  } = useAppSettingsContext();
  const showHiddenVaults = settings.ui.always_show_hidden_vaults || showHiddenVaultsSession;
  const {
    toast: toastState,
    show: showToast,
    showError: baseShowError,
    dismiss: dismissToast,
  } = useErrorToast();
  const showError = useCallback(
    (error: unknown, fallback: I18nKey = "error.unexpected") => {
      if (shouldBumpVaultRootEpoch(error)) {
        void reportVaultRootIntegrityFailure(error);
        return;
      }
      baseShowError(error, fallback);
    },
    [baseShowError, reportVaultRootIntegrityFailure],
  );
  const daemonReady = useDaemonReady();
  const noteSaveGenerationRef = useRef<Map<string, number>>(new Map());
  const blockOpenVaultIdsRef = useRef(new Set<string>());
  const groupedOrderGenRef = useRef<Map<string, number>>(new Map());
  const rowControlsRef = useRef(new Map<string, ReturnType<typeof vaultRowControls>>());
  const groupCollapsedGenRef = useRef<Map<string, number>>(new Map());
  /** Shared across root reorder + assign/ungroup + create-vault group apply. */
  const groupsMutateGenRef = useRef(0);
  const vaultOrderGenRef = useRef(0);
  const repairGenRef = useRef(0);
  const [groupsRepairBusy, setGroupsRepairBusy] = useState(false);
  const groupsRepairLimit = useOperationLimit(groupsRepairBusy);
  const [groupsSanitizeNotice, setGroupsSanitizeNotice] = useState<{
    orphans: number;
    duplicates: number;
  } | null>(null);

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

  const [listSearch, setListSearch] = useState(() =>
    normalizeVaultListSearch(settings.ui.vault_list_search),
  );
  const knownPersistedSearch = useRef(normalizeVaultListSearch(settings.ui.vault_list_search));
  const listSearchRef = useRef(listSearch);
  listSearchRef.current = listSearch;

  useEffect(() => {
    const incoming = normalizeVaultListSearch(settings.ui.vault_list_search);
    if (incoming === knownPersistedSearch.current) return;
    if (listSearchRef.current === knownPersistedSearch.current) {
      setListSearch(incoming);
    }
    knownPersistedSearch.current = incoming;
  }, [settings.ui.vault_list_search]);

  useEffect(() => {
    const next = normalizeVaultListSearch(listSearch);
    if (next === knownPersistedSearch.current) return;
    const timer = window.setTimeout(() => {
      knownPersistedSearch.current = next;
      void patchSettings({ ui: { vault_list_search: next } });
    }, VAULT_LIST_SEARCH_PERSIST_MS);
    return () => window.clearTimeout(timer);
  }, [listSearch, patchSettings]);

  useEffect(() => {
    return () => {
      const next = normalizeVaultListSearch(listSearchRef.current);
      if (next === knownPersistedSearch.current) return;
      knownPersistedSearch.current = next;
      void patchSettings({ ui: { vault_list_search: next } });
    };
  }, [patchSettings]);

  const applyGroupListResultRef = useRef<
    (result: {
      groups: import("@upriv/shared").VaultGroup[];
      invalid: boolean;
      droppedOrphans?: number;
      droppedDuplicateAssignments?: number;
    }) => void
  >(() => {});

  const persistGroupedVaultOrder = useCallback(
    (groupId: string, groupedVaults: string[]) => {
      const generation = (groupedOrderGenRef.current.get(groupId) ?? 0) + 1;
      groupedOrderGenRef.current.set(groupId, generation);
      void (async () => {
        try {
          await vaultGroupService.reorderGroupedVaults(groupId, groupedVaults);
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
    (targetGroupId: string, groupedVaults: string[]) => {
      const generation = ++groupsMutateGenRef.current;
      void (async () => {
        try {
          await vaultGroupService.update({ id: targetGroupId, groupedVaults });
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
    groupsInvalid,
    groupsInvalidDismissed,
    setGroupsInvalidDismissed,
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
    updateNote,
    removeVault,
    addVault,
    touchSessionWrite,
    setVaultRuntimeState,
    updateVaultSettings,
    updateVaultUnlockPreset,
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
  const searchNoMatches =
    searchActive && listRows.length === 0 && (vaults.length > 0 || groups.length > 0);

  const groupsRef = useRef(groups);
  groupsRef.current = groups;
  const vaultsRef = useRef(vaults);
  vaultsRef.current = vaults;

  const applyGroupListResult = useCallback(
    (result: {
      groups: import("@upriv/shared").VaultGroup[];
      invalid: boolean;
      droppedOrphans?: number;
      droppedDuplicateAssignments?: number;
    }) => {
      const previousGroups = groupsRef.current;
      const merged = mergePendingCreatingGroups(
        result.groups,
        pendingCreateGroupsRef.current.values(),
      );
      initializeGroups(merged, result.invalid);
      markVaultsHidden(vaultIdsUnhiddenByGroups(previousGroups, merged), false);
      markVaultsHidden(vaultIdsInHiddenGroups(merged), true);
      const orphans = result.droppedOrphans ?? 0;
      const duplicates = result.droppedDuplicateAssignments ?? 0;
      if (orphans > 0 || duplicates > 0) {
        setGroupsSanitizeNotice({ orphans, duplicates });
      } else {
        setGroupsSanitizeNotice(null);
      }
    },
    [initializeGroups, markVaultsHidden],
  );
  applyGroupListResultRef.current = applyGroupListResult;

  const reloadGroups = useCallback(async () => {
    const result = await vaultGroupService.list();
    applyGroupListResult(result);
  }, [applyGroupListResult, vaultGroupService]);

  const pendingCreatesRef = useRef<Map<string, VaultListItem>>(new Map());
  const pendingCreateGroupsRef = useRef<Map<string, PendingCreateGroupEffect>>(new Map());

  const applyVaultList = useCallback(
    (rows: VaultListItem[], fetchStartedAt: number) => {
      for (const row of rows) {
        pendingCreatesRef.current.delete(row.id);
      }
      initializeVaults(
        mergePendingCreatingVaults(rows, [...pendingCreatesRef.current.values()]),
        fetchStartedAt,
      );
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
    onError: (error) => {
      if (!settingsOnDisk && isVaultRootGoneError(error)) return;
      if (shouldBumpVaultRootEpoch(error)) {
        void reportVaultRootIntegrityFailure(error);
        return;
      }
      showError(error, "toast.refresh_failed");
    },
  });

  const prevVaultRootEpochRef = useRef(vaultRootEpoch);
  useEffect(() => {
    if (prevVaultRootEpochRef.current !== vaultRootEpoch) {
      prevVaultRootEpochRef.current = vaultRootEpoch;
      resetSessionWrites();
    }
  }, [resetSessionWrites, vaultRootEpoch]);

  useEffect(() => {
    let cancelled = false;
    const fetchStartedAt = Date.now();
    void Promise.all([vaultService.listVaults(), vaultGroupService.list()])
      .then(([rows, groupResult]) => {
        if (cancelled) return;
        applyVaultList(rows, fetchStartedAt);
        applyGroupListResult(groupResult);
      })
      .catch((error) => {
        if (cancelled) return;
        // Children stay mounted under Gate. First-run has no `.upriv` yet — do not
        // treat that as mid-session integrity (epoch bump / Setup "lost").
        if (!settingsOnDisk && isVaultRootGoneError(error)) return;
        if (shouldBumpVaultRootEpoch(error)) {
          void reportVaultRootIntegrityFailure(error);
          return;
        }
        showError(error, "toast.refresh_failed");
      });
    return () => {
      cancelled = true;
    };
  }, [
    applyGroupListResult,
    applyVaultList,
    reportVaultRootIntegrityFailure,
    settingsOnDisk,
    showError,
    vaultGroupService,
    vaultRootEpoch,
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
  const [backupListRefresh, setBackupListRefresh] = useState(0);
  /**
   * A create refused for the items it names, until its window is closed. Its
   * row stays, as creating, until the person answers.
   */
  const [refusedImport, setRefusedImport] = useState<
    (ImportBlockedReport & { vaultId: string }) | null
  >(null);
  /**
   * What "Import without them" runs again while that window is open, with no
   * password when nothing can be imported without them. Kept out of render
   * state since it holds the new vault's password; dropped when the window
   * closes.
   */
  const refusedRetryRef = useRef<{ result: CreateVaultResult; password: string | null } | null>(
    null,
  );
  /** The files an import left out on its way into a vault, until their window is closed. */
  const [leftOutImport, setLeftOutImport] = useState<ImportBlockedReport | null>(null);
  const backupJob = useVaultBackupJob(backupService, jobs, {
    onSaved: (vaultId, saved) => {
      updateVaultOutsideBackups(vaultId, saved.outsideBackups);
      const done = t("toast.backup_now_saved", { name: vaultName(vaultId) });
      const switched = switchesMessage(saved.switches, t, vaultName);
      showToast(switched ? `${done} ${switched}` : done);
      setBackupListRefresh((token) => token + 1);
    },
    onFailed: (_vaultId, error) => showError(error, "toast.backup_now_failed"),
    onCancelled: () => {
      showToast(t("toast.backup_now_cancelled"));
    },
    onStopRefused: (_vaultId, error) => showError(error, "error.job_not_stoppable"),
  });
  /** Read the rows again from core: a change or a delete moved a row's keys, state, or session. */
  const reloadVaults = useCallback(() => {
    const fetchStartedAt = Date.now();
    void vaultService.listVaults().then(
      (rows) => applyVaultList(rows, fetchStartedAt),
      (error: unknown) => showError(error, "toast.refresh_failed"),
    );
  }, [applyVaultList, showError, vaultService]);

  // The vaults whose create or store copy a crash cut off go, and the toast
  // names them.
  useUnfinishedSweep(vaultService, settingsOnDisk, vaultRootEpoch, (removed) => {
    showToast(unfinishedVaultsRemovedText(removed.map(vaultName), t), 8000);
    reloadVaults();
  });

  const changeSeqRef = useRef(0);
  /** The settings window shows this screen of the vault, so it shows the outcome itself. */
  const settingsShows = (vaultId: string, area: VaultSettingsAreaId) =>
    modals.settingsVaultId === vaultId && modals.settingsArea === area;
  /** A change's toast, saying when the key copies of its files wait for the next open. */
  const changedToast = (
    key: "toast.password_changed" | "toast.password_change_finished" | "toast.unlock_ram_changed",
    vaultId: string,
    keyCopies: KeyCopies,
    extra = "",
  ) => {
    const name = vaultName(vaultId);
    const waiting = keyCopies === "waiting" ? ` ${t("toast.key_copies_waiting", { name })}` : "";
    const note = extra ? ` ${extra}` : "";
    showToast(`${t(key, { name })}${waiting}${note}`);
  };
  const [passwordOutcome, setPasswordOutcome] = useState<PasswordChangeOutcome | null>(null);
  /** Hand the settings window how a password change or Finish ended. */
  const passwordEnded = (outcome: Omit<PasswordChangeOutcome, "seq">) =>
    setPasswordOutcome({ ...outcome, seq: ++changeSeqRef.current });
  const passwordChange = usePasswordChangeJob(securityService, jobs, {
    onChanged: (result, target) => {
      changedToast("toast.password_changed", target.vaultId, result.keyCopies);
      passwordEnded({ ...target, result, error: null, stopped: false });
      reloadVaults();
    },
    onFinished: (result, target) => {
      changedToast("toast.password_change_finished", target.vaultId, result.keyCopies);
      passwordEnded({ ...target, result, error: null, stopped: false });
      reloadVaults();
    },
    onFailed: (error, target) => {
      passwordEnded({ ...target, result: null, error, stopped: false });
      if (!settingsShows(target.vaultId, "password")) {
        showError(error, "error.settings_save_failed");
      }
      reloadVaults();
    },
    onCancelled: (target) => {
      passwordEnded({ ...target, result: null, error: null, stopped: true });
      showToast(
        target.kind === "finish"
          ? t("vault.change_password.finish_stopped")
          : t("toast.password_change_stopped", { name: vaultName(target.vaultId) }),
      );
      reloadVaults();
    },
    onStopRefused: (error) => showError(error, "error.job_not_stoppable"),
  });
  const [unlockRamOutcome, setUnlockRamOutcome] = useState<UnlockRamChangeOutcome | null>(null);
  /** Hand the settings window how an unlock-RAM change ended. */
  const unlockRamEnded = (outcome: Omit<UnlockRamChangeOutcome, "seq">) =>
    setUnlockRamOutcome({ ...outcome, seq: ++changeSeqRef.current });
  const unlockRamChange = useUnlockRamChangeJob(securityService, jobs, {
    onChanged: (result, target) => {
      updateVaultUnlockPreset(target.vaultId, target.nextPreset);
      const olderBackups =
        result.lowerUnlockRamBackups > 0
          ? t("toast.unlock_ram_older_backups", { count: String(result.lowerUnlockRamBackups) })
          : "";
      changedToast("toast.unlock_ram_changed", target.vaultId, result.keyCopies, olderBackups);
      unlockRamEnded({ ...target, result, error: null, stopped: false });
    },
    onFailed: (error, target) => {
      unlockRamEnded({ ...target, result: null, error, stopped: false });
      if (!settingsShows(target.vaultId, "kdf")) showError(error, "error.settings_save_failed");
    },
    onCancelled: (target) => {
      unlockRamEnded({ ...target, result: null, error: null, stopped: true });
      showToast(t("toast.unlock_ram_change_stopped", { name: vaultName(target.vaultId) }));
    },
    onStopRefused: (error) => showError(error, "error.job_not_stoppable"),
  });
  const [storageOutcome, setStorageOutcome] = useState<StorageChangeOutcome | null>(null);
  /** Hand the settings window how a Storage change ended. */
  const storageEnded = (outcome: Omit<StorageChangeOutcome, "seq">) =>
    setStorageOutcome({ ...outcome, seq: ++changeSeqRef.current });
  const storageChange = useStorageChangeJob(securityService, jobs, {
    onChanged: (result, target) => {
      updateVaultStorageMode(target.vaultId, result.storage.mode);
      showToast(t("toast.storage_changed", { name: vaultName(target.vaultId) }));
      storageEnded({ ...target, result, error: null, stopped: false });
    },
    onFailed: (error, target) => {
      storageEnded({ ...target, result: null, error, stopped: false });
      if (!settingsShows(target.vaultId, "storage")) {
        showError(error, "error.settings_save_failed");
      }
    },
    onCancelled: (target) => {
      storageEnded({ ...target, result: null, error: null, stopped: true });
      showToast(t("toast.storage_change_stopped", { name: vaultName(target.vaultId) }));
    },
    onStopRefused: (error) => showError(error, "error.job_not_stoppable"),
  });
  /** The vault whose Import into vault window is open. */
  const [importIntoVaultId, setImportIntoVaultId] = useState<string | null>(null);
  /** What that window opens with after core refused its password. */
  const [importIntoRetry, setImportIntoRetry] = useState<ImportIntoRetry | null>(null);
  /** An import into a vault the walk refused, until its window is closed. */
  const [refusedImportInto, setRefusedImportInto] = useState<ImportBlockedReport | null>(null);
  /** Runs that import again without the refused items. It holds the password, so it is no state. */
  const importIntoLeaveOutRef = useRef<(() => boolean) | null>(null);
  // The vault's rows and its Backups window change once the import closes it.
  const importIntoEnded = () => {
    setBackupListRefresh((token) => token + 1);
    reloadVaults();
  };
  const importInto = useImportIntoJob(vaultService, lifecycleService, jobs, {
    onImported: (result, target) => {
      if (result.storageReset) updateVaultStorageMode(target.vaultId, "encrypted_dir");
      showToast(importedIntoText(result, target.vaultName, t, vaultName), 8000);
      const leftOut = leftOutReport(target.vaultName, result);
      if (leftOut) setLeftOutImport(leftOut);
      importIntoEnded();
    },
    onBlocked: (blocked, target, leaveOut) => {
      importIntoLeaveOutRef.current = leaveOut;
      setRefusedImportInto({ vaultName: target.vaultName, blocked, stage: "refused" });
    },
    onFailed: (error, target, choice) => {
      if (shouldBumpVaultRootEpoch(error)) {
        void reportVaultRootIntegrityFailure(error);
        return;
      }
      // A refused password opens the window again, with what it chose.
      const errorKey = desktopErrorI18nKey(error, "error.unexpected");
      if (errorOnPasswordField(errorKey)) {
        setImportIntoRetry({ vaultId: target.vaultId, choice, errorKey });
        setImportIntoVaultId(target.vaultId);
        return;
      }
      const space = importSpaceShortText(error, t);
      if (space) showToast(space, 8000);
      else showError(error);
      importIntoEnded();
    },
    onCancelled: (target) => {
      showToast(t("toast.import_into_stopped_nothing", { name: target.vaultName }));
      importIntoEnded();
    },
    onStopRefused: (error) => showError(error, "error.job_not_stoppable"),
  });
  /** Start the import the window chose; the window closes. False, with a toast, while another runs. */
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
    setImportIntoVaultId(null);
    setImportIntoRetry(null);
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
    onCancelled: () => showToast(t("error.job_cancelled")),
    onStopRefused: (error) => showError(error, "error.job_not_stoppable"),
  });
  const quitClose = useQuitCloseProgress(vaults, setVaultRuntimeState);
  /** The Delete now that waits for its confirmation, from the row's More options. */
  const [deleteNowAsk, setDeleteNowAsk] = useState<{
    vaultId: string;
    subject: DeleteNowSubject;
  } | null>(null);
  // The Backups window reads its list again, and the rows their outside
  // backups (`outsideBackups`), once a delete of backups ends.
  const backupDeleteEnded = () => {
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
        backupDeleteEnded();
      },
      // A refusal leaves everything as it was; a failure once the delete
      // began leaves its marks, and Continue finishes it.
      onFailed: (error, item) => {
        if (shouldBumpVaultRootEpoch(error)) {
          void reportVaultRootIntegrityFailure(error);
          return;
        }
        if (item.kind === "backups") {
          showError(error, "toast.backup_delete_failed");
          backupDeleteEnded();
        } else {
          showError(error);
          reloadVaults();
        }
      },
      onStopped: (item) => {
        if (item.kind === "backups") {
          showToast(t("toast.backups_delete_stopped", { name: item.displayName }));
          backupDeleteEnded();
        } else {
          showToast(t("toast.vault_delete_stopped", { name: item.displayName }));
          reloadVaults();
        }
      },
    },
    { paused: quitClose.quitStarted, dataFolderEpoch: vaultRootEpoch },
  );
  const backupExportFolder = useExportFolder(t("modal.backup.export_picker_title"));
  const backupExport = useBackupExportJob(backupService, jobs, {
    onExported: (written) => {
      showToast(t("toast.backup_export_saved", { name: fileNameOfPath(written.path) }));
    },
    onFailed: (error) => {
      if (shouldBumpVaultRootEpoch(error)) {
        void reportVaultRootIntegrityFailure(error);
        return;
      }
      showError(error, "toast.backup_export_failed");
    },
    onCancelled: () => {
      showToast(t("toast.backup_export_cancelled"));
    },
    onStopRefused: (error) => showError(error, "error.job_not_stoppable"),
  });
  const dataFolderService = useDataFolderService();
  const dataFolderExport = useDataFolderExportJob(dataFolderService, jobs, {
    onExported: (written) => {
      showToast(t("toast.data_folder_exported", { name: fileNameOfPath(written.path) }));
    },
    onFailed: (error) => {
      if (shouldBumpVaultRootEpoch(error)) {
        void reportVaultRootIntegrityFailure(error);
        return;
      }
      showError(error, "toast.data_folder_export_failed");
    },
    onCancelled: () => {
      showToast(t("toast.data_folder_export_cancelled"));
    },
    onStopRefused: (error) => showError(error, "error.job_not_stoppable"),
  });
  // The export holds every vault: none may open until it ends. A delete in
  // the queue, running or waiting, holds its vault too, and so does an import
  // into it.
  blockOpenVaultIdsRef.current = new Set(
    [
      passwordChange.job?.vaultId,
      unlockRamChange.job?.vaultId,
      storageChange.job?.vaultId,
      rebuild.job?.vaultId,
      backupJob.job?.vaultId,
      importInto.job?.vaultId,
      ...deletes.pipeline.deletingVaultIds,
      ...deletes.pipeline.deletingBackupsVaultIds,
      ...(dataFolderExport.job ? vaults.map((vault) => vault.id) : []),
    ].filter((id): id is string => id != null),
  );

  const settingsPersistVaultIdsRef = useRef(new Set<string>());

  useEffect(() => {
    if (!lifecycleRequest || !blockOpenVaultIdsRef.current.has(lifecycleRequest.vaultId)) return;
    setLifecycleRequest(null);
  }, [
    backupJob.job,
    dataFolderExport.job,
    deletes.pipeline,
    importInto.job,
    lifecycleRequest,
    passwordChange.job,
    rebuild.job,
    setLifecycleRequest,
    storageChange.job,
    unlockRamChange.job,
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
    onStorageReset: (vaultId) => updateVaultStorageMode(vaultId, "encrypted_dir"),
    onOutsideBackups: updateVaultOutsideBackups,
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
  openWithPasswordRef.current = lifecycle.openWithPassword;
  // The Export window follows its vault's export while one runs.
  const shownExportJob =
    lifecycle.exportJob?.vaultId === modals.exportVaultId ? lifecycle.exportJob : null;
  const exportRun: VaultExportRun | null = shownExportJob
    ? {
        format: shownExportJob.format,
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

  const existingVaultIds = useMemo(() => vaults.map((vault) => vault.id), [vaults]);
  const existingOrders = useMemo(() => vaults.map((vault) => vault.order ?? 0), [vaults]);
  const existingDisplayNames = useMemo(() => vaults.map((vault) => vault.displayName), [vaults]);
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
  const unlockRamJob = unlockRamChange.job;
  const storageJob = storageChange.job;
  const rebuildJob = rebuild.job;
  const backupNowJob = backupJob.job;
  const deletePipeline = deletes.pipeline;
  const runningDelete = deletes.running;
  const importIntoJob = importInto.job;
  const importCloseBackup = importInto.closeBackup;
  const ownIngestVaultIds = useMemo(
    () => [
      ...(lifecycle.pipelineListStatus.creatingVaultIds ?? []),
      ...(refusedImport ? [refusedImport.vaultId] : []),
      ...(lifecycle.pipelineListStatus.importingVaultIds ?? []),
      ...(importIntoJob ? [importIntoJob.vaultId] : []),
    ],
    [
      importIntoJob,
      lifecycle.pipelineListStatus.creatingVaultIds,
      lifecycle.pipelineListStatus.importingVaultIds,
      refusedImport,
    ],
  );
  const orphanedJobs = useOrphanedVaultJobs(vaults, ownIngestVaultIds, jobs, {
    onJobEnded: reloadVaults,
    onStopRefused: (error) => showError(error, "error.job_not_stoppable"),
  });
  const pipelineListStatus = useMemo(() => {
    // A close this window started keeps its own row; the quit only adds the rest.
    const rowWork = {
      ...orphanedJobs.rowWork,
      ...quitClose.rowWork,
      ...lifecycle.pipelineListStatus.rowWork,
    };
    for (const job of [
      passwordJob,
      unlockRamJob,
      storageJob,
      rebuildJob,
      backupNowJob,
      importIntoJob,
    ]) {
      if (!job) continue;
      rowWork[job.vaultId] = vaultRowJobWork({
        startedAt: job.startedAt,
        stoppable: job.progress?.stoppable ?? true,
        stoppingSince: job.stoppingSince,
      });
    }
    if (importCloseBackup) {
      rowWork[importCloseBackup.vaultId] = vaultRowJobWork({
        startedAt: importCloseBackup.startedAt,
        stoppable: importCloseBackup.progress?.stoppable ?? true,
        stoppingSince: importCloseBackup.stoppingSince,
      });
    }
    // A waiting delete's row cancels it; the running one has no row Stop:
    // Delete now, in More options, ends it early.
    Object.assign(rowWork, deletePipeline.rowWork);
    return {
      ...lifecycle.pipelineListStatus,
      // A refused create waits for its window's answer, still creating.
      creatingVaultIds: refusedImport
        ? [...(lifecycle.pipelineListStatus.creatingVaultIds ?? []), refusedImport.vaultId]
        : lifecycle.pipelineListStatus.creatingVaultIds,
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
      kdfChangeVaultIds: unlockRamJob ? [unlockRamJob.vaultId] : undefined,
      storageChangeVaultIds: storageJob ? [storageJob.vaultId] : undefined,
      deletingVaultIds: deletePipeline.deletingVaultIds,
      deletingBackupsVaultIds: deletePipeline.deletingBackupsVaultIds,
      overwritingDeleteVaultIds: deletePipeline.overwritingDeleteVaultIds,
      deleteNowVaultIds: deletePipeline.deleteNowVaultIds,
      // A password change writing its Back up first zip, or an import's close
      // writing its backup, shows as backing up.
      backupJobVaultIds: [
        ...(backupNowJob ? [backupNowJob.vaultId] : []),
        ...(changeBackupVaultId !== null ? [changeBackupVaultId] : []),
        ...(importCloseBackup ? [importCloseBackup.vaultId] : []),
      ],
      backupExportVaultIds: backupExport.job ? [backupExport.job.vaultId] : undefined,
      dataFolderExporting: dataFolderExport.job !== null,
      rowWork,
    };
  }, [
    backupExport.job,
    backupNowJob,
    changeBackupVaultId,
    dataFolderExport.job,
    deletePipeline,
    importCloseBackup,
    importIntoJob,
    lifecycle.pipelineListStatus,
    orphanedJobs.rowWork,
    passwordJob,
    quitClose,
    rebuildJob,
    refusedImport,
    storageJob,
    unlockRamJob,
  ]);

  useRefreshWhileImporting(vaults, ownIngestVaultIds, reloadVaults);

  const {
    cancel: cancelDelete,
    deleteNow: deleteNowRunning,
    enqueue: enqueueDelete,
    waiting: waitingDeletes,
  } = deletes;
  /** Stop the work a row shows, whichever owner runs it, or cancel its waiting deletes. */
  const stopRowWork = useCallback(
    (vaultId: string) => {
      const deleteWork = deletePipeline.rowWork[vaultId];
      if (deleteWork) {
        // A running delete has no row Stop. A row whose deletes all wait
        // cancels every one of them: nothing was touched for them.
        if (deleteWork.stop !== "ready") return;
        for (const item of waitingDeletes) {
          if (item.vaultId === vaultId) cancelDelete(item.id);
        }
        return;
      }
      if (passwordJob?.vaultId === vaultId) passwordChange.stop();
      else if (unlockRamJob?.vaultId === vaultId) unlockRamChange.stop();
      else if (storageJob?.vaultId === vaultId) storageChange.stop();
      else if (rebuildJob?.vaultId === vaultId) rebuild.stop();
      else if (backupNowJob?.vaultId === vaultId) backupJob.stop();
      else if (importCloseBackup?.vaultId === vaultId) importInto.stopBackup();
      else if (importIntoJob?.vaultId === vaultId) importInto.stop();
      else if (!orphanedJobs.stop(vaultId)) lifecycle.stopVaultWork(vaultId);
    },
    [
      backupJob,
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
      unlockRamChange,
      unlockRamJob,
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
    for (const [vaultId, work] of Object.entries(pipelineListStatus.rowWork ?? {})) {
      // A waiting delete is no quit work: the quit drops it, having touched nothing.
      if (work.stop === null || vaultId in deletePipeline.rowWork) continue;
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
    for (const job of [backupExport.job, dataFolderExport.job]) {
      if (!job) continue;
      const isBackup = job === backupExport.job;
      items.push({
        key: isBackup ? "backup_export" : "data_folder_export",
        label: isBackup
          ? `${nameOf(backupExport.job?.vaultId ?? "")} · ${t("modal.backup.export")}`
          : t("modal.data_folder_export.title"),
        startedAt: job.startedAt,
        stoppingSince: job.stoppingSince,
        stoppable: job.progress?.stoppable ?? true,
        stop: isBackup ? backupExport.stop : dataFolderExport.stop,
      });
    }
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
    backupExport.job,
    backupExport.stop,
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

  /**
   * Run the create of a vault whose row is listed. `leaveOut`: the person
   * chose to import without the items that cannot be imported.
   */
  const runCreate = useCallback(
    (result: CreateVaultResult, password: string, leaveOut: boolean) => {
      const welcome = buildVaultWelcomeFiles(result, { t, locale });
      const importPackage = createVaultImportPackage(result, password);
      lifecycle.startCreatePipeline(
        result.vaultId,
        async (job) => {
          const created = await vaultService.createVault(
            {
              password,
              unlockPreset: result.unlockPreset,
              settings: result.settings,
              importPackage:
                importPackage && leaveOut ? { ...importPackage, leaveOut } : importPackage,
              welcome,
            },
            job,
          );
          return created;
        },
        {
          onComplete: (ending) => {
            const leftOut = leftOutReport(result.displayName, ending);
            if (leftOut) setLeftOutImport(leftOut);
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
                      groupedVaults: [result.vaultId],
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
                      groupedVaults: [
                        ...target.groupedVaults.filter((id) => id !== result.vaultId),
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
                const rows = await vaultService.listVaults();
                applyVaultList(rows, fetchStartedAt);
                if (rows.some((row) => row.id === result.vaultId)) {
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
          onBlocked: (blocked) => {
            refusedRetryRef.current = { result, password: blocked.whole ? null : password };
            setRefusedImport({
              vaultId: result.vaultId,
              vaultName: result.displayName,
              blocked,
              stage: "refused",
            });
          },
        },
      );
    },
    [
      applyGroupListResult,
      applyVaultList,
      dropCreatePlaceholder,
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
    (result: CreateVaultResult, password: string) => {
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
      runCreate(result, password, false);
    },
    [addVault, lifecycle.pipeline, runCreate, setGroups, vaults],
  );

  const settingsVaultId = modals.settingsVaultId;
  const setSettingsVaultId = modals.setSettingsVaultId;

  const handleVaultSettingsSaved = useCallback(
    (vaultId: string, patch: Parameters<typeof updateVaultSettings>[1]) => {
      const previous = vaults.find((vault) => vault.id === vaultId);
      updateVaultSettings(vaultId, patch);
      if (patch.id && patch.id !== vaultId && settingsVaultId === vaultId) {
        setSettingsVaultId(patch.id);
      }
      if (patch.id && patch.id !== vaultId && settings.app.last_opened_vault.trim() === vaultId) {
        void patchSettings({ app: { last_opened_vault: patch.id } }, { memoryOnly: true });
      }
      recordVaultHiddenIfNeeded(previous?.hidden, patch.hidden);
    },
    [
      patchSettings,
      recordVaultHiddenIfNeeded,
      setSettingsVaultId,
      settings.app.last_opened_vault,
      settingsVaultId,
      updateVaultSettings,
      vaults,
    ],
  );

  /** A new vault would land beside a data-folder copy in progress. Core refuses it too. */
  const refuseCreateWhileDataFolderExports = useCallback((): boolean => {
    if (!dataFolderExport.job) return false;
    showToast(t("error.data_folder_export_busy"));
    return true;
  }, [dataFolderExport.job, showToast, t]);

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
          existingDisplayNames,
          groupIdContainingVault(groups, modals.backupVault.id),
        ),
      );
      modals.setCreateVaultInitialStep("source");
      modals.setBackupVaultId(null);
      modals.setCreateVaultOpen(true);
    },
    [existingDisplayNames, existingOrders, groups, modals, refuseCreateWhileDataFolderExports],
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
          existingDisplayNames,
          shape: source.shape,
        }),
        "source",
      );
    },
    [existingDisplayNames, existingOrders, openCreateVaultWithDraft, showToast, t],
  );

  const blockingUiOpen = Boolean(
    modals.createVaultOpen ||
    modals.settingsGroupId ||
    modals.deleteGroupId ||
    modals.appSettingsOpen ||
    modals.dataFolderOpen ||
    modals.logsOpen ||
    modals.helpOpen ||
    modals.noteVaultId ||
    modals.backupVaultId ||
    modals.settingsVaultId ||
    modals.deleteVaultId ||
    modals.lifecycleRequest ||
    modals.recoveryVaultId ||
    importIntoVaultId ||
    fileManagerMaximized,
  );

  const importDrop = useVaultImportDrop({
    enabled: !blockingUiOpen,
    onAcceptImportPackage: handleDroppedImportPackage,
  });

  const handleNoteChange = useCallback(
    async (vaultId: string, note: string): Promise<boolean> => {
      if (rowControlsRef.current.get(vaultId)?.noteBlocked) return false;
      if (!vaultService.canPersistSettings) {
        showError(
          new RpcError("not_implemented", "Vault note save is not implemented"),
          APP_SETTINGS_ERROR_I18N_KEYS.SAVE_FAILED,
        );
        return false;
      }
      const previous = vaults.find((item) => item.id === vaultId)?.note ?? "";
      updateNote(vaultId, note);
      const nextGeneration = (noteSaveGenerationRef.current.get(vaultId) ?? 0) + 1;
      noteSaveGenerationRef.current.set(vaultId, nextGeneration);

      try {
        const settings = await vaultService.getSettings(vaultId);
        if (noteSaveGenerationRef.current.get(vaultId) !== nextGeneration) return false;
        if (!settings) {
          throw new RpcError(VAULT_ERROR_CODES.NOT_FOUND, `vault settings not found: ${vaultId}`);
        }
        await vaultService.registerSettings(vaultId, {
          ...settings,
          vault: { ...settings.vault, note },
        });
        if (noteSaveGenerationRef.current.get(vaultId) !== nextGeneration) return false;
        return true;
      } catch (error) {
        if (noteSaveGenerationRef.current.get(vaultId) !== nextGeneration) return false;
        updateNote(vaultId, previous);
        showError(error, APP_SETTINGS_ERROR_I18N_KEYS.SAVE_FAILED);
        return false;
      }
    },
    [showError, updateNote, vaultService, vaults],
  );

  /** The vault's folder is gone: drop its row, its place in a group, and its windows. */
  function forgetDeletedVault(vaultId: string) {
    lifecycle.handleVaultDelete(vaultId);
    removeVault(vaultId);
    void reloadGroups().catch((error: unknown) => showError(error, "toast.refresh_failed"));
    if (modals.settingsVaultId === vaultId) {
      modals.setSettingsVaultId(null);
      modals.setSettingsArea(null);
    }
    if (modals.noteVaultId === vaultId) modals.setNoteVaultId(null);
    if (modals.backupVaultId === vaultId) modals.setBackupVaultId(null);
    if (modals.vaultInfoVaultId === vaultId) modals.setVaultInfoVaultId(null);
    if (modals.deleteVaultId === vaultId) modals.setDeleteVaultId(null);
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
      if (!vaultConfigEditAllowed("action.delete_backups", vault, pipelineListStatus)) return false;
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
        const backups = runningDelete?.vaultId === vault.id && runningDelete.kind === "backups";
        setDeleteNowAsk({ vaultId: vault.id, subject: backups ? "backups" : "vault" });
        return;
      }
      enqueueVaultDelete(
        vault.id,
        { mode: vault.deleteMode ?? DEFAULT_DELETE_MODE, outsideBackups: false },
        false,
      );
    },
    [enqueueVaultDelete, runningDelete],
  );

  /**
   * Delete now, once confirmed: for the delete that runs, of the vault or of
   * its backups, or a Continue with no overwrite for one that did not finish.
   */
  const confirmDeleteNow = useCallback(() => {
    const ask = deleteNowAsk;
    setDeleteNowAsk(null);
    if (!ask) return;
    if (runningDelete?.vaultId === ask.vaultId) {
      deleteNowRunning();
      return;
    }
    const vault = vaults.find((one) => one.id === ask.vaultId);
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
        groupedVaults: [...groupedVaultIds],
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
      groupedVaults: string[];
      groupedVaultSort: GroupedVaultSortMode;
      groupedVaultSortDirection: VaultListSortDirection;
      hidden: boolean;
    }) => {
      if (!modals.settingsGroup) return;
      const generation = ++groupsMutateGenRef.current;
      await vaultGroupService.update({
        id: modals.settingsGroup.id,
        displayName: patch.displayName,
        order: patch.order,
        groupedVaults: patch.groupedVaults,
        groupedVaultSort: patch.groupedVaultSort,
        groupedVaultSortDirection: patch.groupedVaultSortDirection,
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
    modals.setDeleteGroupId(null);
  }, [applyGroupListResult, modals, vaultGroupService]);

  const handleToggleGroupCollapsed = useCallback(
    (groupId: string) => {
      const current = groups.find((g) => g.id === groupId);
      if (!current) return;
      const nextCollapsed = !current.collapsed;
      const generation = (groupCollapsedGenRef.current.get(groupId) ?? 0) + 1;
      groupCollapsedGenRef.current.set(groupId, generation);
      setGroupCollapsed(groupId, nextCollapsed);
      // Only patch collapsed — full upsert would overwrite local/persisted groupedVaults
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

  const handleRepairGroups = useCallback(async () => {
    const generation = ++repairGenRef.current;
    setGroupsRepairBusy(true);
    try {
      await vaultGroupService.repair();
      if (generation !== repairGenRef.current) return;
      await reloadGroups();
    } catch (error) {
      if (generation !== repairGenRef.current) return;
      showError(error, "error.unexpected");
    } finally {
      if (generation === repairGenRef.current) setGroupsRepairBusy(false);
    }
  }, [reloadGroups, showError, vaultGroupService]);

  useEffect(() => {
    if (!groupsRepairLimit.timedOut || !groupsRepairBusy) return;
    repairGenRef.current += 1;
    setGroupsRepairBusy(false);
    showError(
      new RpcError("rpc_timeout", "vault_group_repair timed out"),
      "error.operation_timed_out",
    );
  }, [groupsRepairLimit.timedOut, groupsRepairBusy, showError]);

  const handleVaultGroupAssignmentChange = useCallback(
    async (vaultId: string, groupId: string | null) => {
      const currentGroups = groupsRef.current;
      const currentGroup = currentGroups.find((g) => g.groupedVaults.includes(vaultId)) ?? null;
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
            groupedVaults: [...target.groupedVaults.filter((id) => id !== vaultId), vaultId],
          });
        } else if (currentGroup) {
          await vaultGroupService.update({
            id: currentGroup.id,
            groupedVaults: currentGroup.groupedVaults.filter((id) => id !== vaultId),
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
    if (area === "kdf" && unlockRamJob && unlockRamJob.vaultId !== vaultId) {
      showToast(t("vault.unlock_ram_change.busy"));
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
          stoppingSince: lifecycle.closeNowAskedAt.get(closeBackup.vaultId) ?? null,
        }
      : null;
  const importCloseBackupShown =
    importInto.closeBackup !== null && importInto.closeBackup.vaultId === backupsVaultId
      ? importInto.closeBackup
      : null;

  return {
    isReady: isReady && daemonReady,
    openFromVault,
    header: {
      onRefresh: () => {
        void refresh();
      },
      isRefreshing,
      onOpenSystemSettings: () => {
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
        vaults.filter((vault) => resolveVaultDisplayStatus(vault) === "open").length > 1,
      onCloseAllVaults: () => {
        lifecycle.closeAllOpenVaults();
      },
      onViewLogs: () => modals.setLogsOpen(true),
      onOpenHelp: () => modals.setHelpOpen(true),
      onOpenSystemInfo: () => modals.setSystemInfoOpen(true),
    },
    list: {
      vaults,
      groups,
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
      allVaultsHidden: !searchActive && vaults.length > 0 && visibleVaults.length === 0,
      searchNoMatches,
      canReorder,
      vaultListShowDrag,
      vaultListAllowDragIntoGroup,
      draggingId,
      dragOverId,
      dragPointer,
      pointerDrag,
      groupsInvalid: groupsInvalid && !groupsInvalidDismissed,
      groupsSanitizeNotice,
      groupsRepairBusy,
      onRepairGroups: () => {
        void handleRepairGroups();
      },
      onDismissGroupsInvalid: () => setGroupsInvalidDismissed(true),
      onDismissGroupsSanitizeNotice: () => setGroupsSanitizeNotice(null),
      onCreateFromScratch: handleCreateFromScratch,
      onImportPackage: handleImportPackage,
      onOpenBackups: modals.setBackupVaultId,
      onOpenNote: modals.setNoteVaultId,
      onOpenVaultInfo: modals.setVaultInfoVaultId,
      onOpenSettings: openSettings,
      onOpenDelete: modals.setDeleteVaultId,
      onOpenGroupSettings: modals.setSettingsGroupId,
      onOpenGroupDelete: modals.setDeleteGroupId,
      onToggleGroupCollapsed: handleToggleGroupCollapsed,
      onExportVault: (vault: VaultListItem) => {
        if (dataFolderExport.job) {
          showToast(t("error.data_folder_export_busy"));
          return;
        }
        lifecycle.handleExportVault(vault);
      },
      onOpenImportInto: (vaultId: string) => {
        setImportIntoRetry(null);
        setImportIntoVaultId(vaultId);
      },
      onLockVault: lifecycle.handleLockVault,
      onUnlockVault: lifecycle.handleUnlockVault,
      onCloseNow: lifecycle.handleCloseNow,
      onStopWork: (vault: VaultListItem) => stopRowWork(vault.id),
      onDeleteWork: handleDeleteWork,
      deleteNow: {
        open: deleteNowAsk !== null,
        subject: deleteNowAsk?.subject ?? "vault",
        contextTitle: vaults.find((vault) => vault.id === deleteNowAsk?.vaultId)?.displayName,
        onCancel: () => setDeleteNowAsk(null),
        onConfirm: confirmDeleteNow,
      },
      onPlainRecordRetry: () => void refresh(),
      onPlainRecordForget: (vault: VaultListItem, token: string) => {
        void lifecycleService
          .forgetPlainRecord(vault.id, token)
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
        ? (pipelineListStatus.rowWork?.[modals.lifecycleVault.id] ?? null)
        : null,
      lifecycleVerifyErrorKey: lifecycle.credentialErrorKey,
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
      heldOpen: lifecycle.heldOpen,
      heldCount: lifecycle.heldCount,
      heldPaths: lifecycle.heldPaths,
      heldSubmitting: lifecycle.heldSubmitting,
      onHeldApply: lifecycle.onHeldApply,
      onHeldRestore: lifecycle.onHeldRestore,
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
      // A refused create or import asks first; the files an import left out wait their turn.
      report: refusedImport ?? refusedImportInto ?? leftOutImport,
      onLeaveOut: () => {
        if (refusedImport) {
          const retry = refusedRetryRef.current;
          refusedRetryRef.current = null;
          setRefusedImport(null);
          if (retry?.password != null) runCreate(retry.result, retry.password, true);
          else if (retry) dropCreatePlaceholder(retry.result.vaultId);
          return;
        }
        const leaveOut = importIntoLeaveOutRef.current;
        importIntoLeaveOutRef.current = null;
        setRefusedImportInto(null);
        if (leaveOut && !leaveOut()) showToast(t("toast.import_into_busy"));
      },
      onClose: () => {
        if (refusedImport) {
          const retry = refusedRetryRef.current;
          refusedRetryRef.current = null;
          setRefusedImport(null);
          if (retry) dropCreatePlaceholder(retry.result.vaultId);
          return;
        }
        if (refusedImportInto) {
          importIntoLeaveOutRef.current = null;
          setRefusedImportInto(null);
          return;
        }
        setLeftOutImport(null);
      },
    },
    note: {
      vault: modals.noteVault,
      open: modals.noteVaultId !== null,
      onClose: () => modals.setNoteVaultId(null),
      onNoteChange: handleNoteChange,
      saveHeld:
        modals.noteVault != null &&
        vaultRowControls(modals.noteVault, pipelineListStatus).noteBlocked,
    },
    backups: {
      vault: modals.backupVault,
      open: modals.backupVaultId !== null,
      canSaveNow:
        modals.backupVault !== null &&
        vaultCanSaveBackupNow(modals.backupVault, pipelineListStatus),
      saveJob:
        backupJob.job !== null && backupJob.job.vaultId === modals.backupVault?.id
          ? backupJob.job
          : null,
      closeBackup: closeBackupShown ?? importCloseBackupShown,
      onStopSave: backupJob.stop,
      onStopCloseBackup: () => {
        if (closeBackupShown) lifecycle.hurryRunningClose(closeBackupShown.vaultId);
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
        if (backupJob.job) {
          if (backupJob.job.vaultId !== vault.id) showToast(t("toast.backup_now_busy"));
          return;
        }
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
      deleteAllowed:
        modals.backupVault !== null &&
        vaultConfigEditAllowed("action.delete_backups", modals.backupVault, pipelineListStatus),
      deleteQueue: deletes,
      onDelete: (keys: readonly string[], mode: DeleteMode, now: boolean) =>
        modals.backupVault !== null && enqueueBackupDelete(modals.backupVault, keys, mode, now),
      onCancelDelete: cancelDelete,
      onDeleteNow: deleteNowRunning,
    },
    importInto: {
      vault: vaults.find((vault) => vault.id === importIntoVaultId) ?? null,
      job: importIntoJob,
      retry: importIntoRetry,
      onClose: () => {
        setImportIntoVaultId(null);
        setImportIntoRetry(null);
      },
      onImport: startImportInto,
      onStop: importInto.stop,
    },
    exportVault: {
      vault: modals.exportVault,
      open: modals.exportVaultId !== null,
      running: exportRun,
      passwordError:
        modals.exportPasswordError && modals.exportPasswordError.vaultId === modals.exportVaultId
          ? modals.exportPasswordError.message
          : null,
      folders: exportFolders,
      onClose: () => {
        modals.setExportVaultId(null);
        modals.setExportPasswordError(null);
      },
      onConfirm: lifecycle.handleConfirmExportVault,
      onStop: lifecycle.handleStopExportVault,
      onPasswordEdited: () => modals.setExportPasswordError(null),
    },
    settings: {
      vault: modals.settingsVault,
      area: modals.settingsArea,
      open: modals.settingsVaultId !== null && modals.settingsArea !== null,
      onClose: () => {
        modals.setSettingsVaultId(null);
        modals.setSettingsArea(null);
      },
      onVaultSettingsSaved: handleVaultSettingsSaved,
      onPersistBusyChange: (vaultIds: readonly string[] | null) => {
        settingsPersistVaultIdsRef.current = new Set(vaultIds ?? []);
      },
      onNotice: showToast,
      passwordJob,
      passwordOutcome,
      onChangePassword: passwordChange.changePassword,
      onFinishPasswordChange: passwordChange.finish,
      onStopPasswordChange: passwordChange.stop,
      unlockRamJob,
      unlockRamOutcome,
      onChangeKdf: unlockRamChange.changeKdf,
      onStopUnlockRamChange: unlockRamChange.stop,
      storageJob,
      storageOutcome,
      onChangeStorage: storageChange.changeStorage,
      onStopStorageChange: storageChange.stop,
      groups,
      otherDisplayNames: vaults
        .filter((item) => item.id !== modals.settingsVault?.id)
        .map((item) => item.displayName),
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
      group: modals.settingsGroup,
      open: modals.settingsGroupId !== null,
      onClose: () => modals.setSettingsGroupId(null),
      onSave: handleSaveGroup,
      onBusyTimeout: () => {
        groupsMutateGenRef.current += 1;
      },
      vaults: visibleVaults,
      includeHidden: showHiddenVaults,
      groups,
    },
    groupDelete: {
      group: modals.deleteGroup,
      open: modals.deleteGroupId !== null,
      onClose: () => modals.setDeleteGroupId(null),
      onDelete: handleDeleteGroup,
      onBusyTimeout: () => {
        groupsMutateGenRef.current += 1;
      },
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
      exportControls: dataFolderService
        ? {
            canStart: dataFolderExportCanStart,
            job: dataFolderExport.job,
            written: dataFolderExport.written,
            clearWritten: dataFolderExport.clearWritten,
            outsideBackups: vaults.filter((vault) => vault.outsideBackups).length,
            onStart: (destDir: string, name: string, includeBackups: boolean) =>
              dataFolderExportCanStart && dataFolderExport.start(destDir, name, includeBackups),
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
    systemInfo: {
      open: modals.systemInfoOpen,
      onClose: () => modals.setSystemInfoOpen(false),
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
    createVault: {
      open: modals.createVaultOpen,
      existingVaultIds,
      existingOrders,
      existingDisplayNames,
      groups,
      initialDraft: modals.createVaultInitialDraft,
      initialStep: modals.createVaultInitialStep,
      onClose: modals.closeCreateVault,
      onCreate: handleCreateVault,
    },
  };
}
