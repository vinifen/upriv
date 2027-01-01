import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Platform, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  applyPendingCreateGroupEffect,
  applyVaultListHierarchySort,
  applyVaultSettingsListPatch,
  applyVaultKdfCost,
  applyVaultStorageMode,
  withOutsideBackups,
  buildCreatingVaultListItem,
  buildPendingCreateGroupEffect,
  assignVaultToGroup,
  canReorderVaultList,
  displayNameToGroupId,
  filterVisibleVaults,
  mergePendingCreatingGroups,
  mergePendingCreatingVaults,
  pendingCreateGroupId,
  rollbackPendingCreateGroupEffect,
  mergeVaultListSnapshot,
  filterVaultListRowsBySearch,
  groupedVaultDropInsertsAfter,
  hiddenOmittedRootGroups,
  hiddenUngroupedRootVaults,
  insertUngroupedVaultAtRoot,
  importedIntoText,
  importSpaceShortText,
  isVaultPipelineDisplayBusy,
  remapVaultIdInGroups,
  removeVaultFromGroups,
  sortVaultsByOrder,
  vaultIdsInHiddenGroups,
  vaultIdsUnhiddenByGroups,
  vaultGroupsUnavailable,
  vaultNamesTaken,
  dataFolderCanDeleteInUse,
  dataFolderCanExport,
  fileNameOfPath,
  isVaultDeleteUnfinished,
  vaultDeleteHold,
  vaultExportToast,
  vaultRowControls,
  VAULT_DELETE_HOLD_I18N_KEY,
  resolveVaultListStatus,
  vaultCanExport,
  vaultCanSaveBackupNow,
  RpcError,
  shouldBumpDataFolderEpoch,
  shouldRecordVaultHidden,
  VAULT_ERROR_CODES,
  VAULT_ROW_DENSITY,
  vaultBlocksColumnCount,
  buildVaultWelcomeFiles,
  createVaultImportPackage,
  importAnswer,
  importBlockedCopy,
  importQuestion,
  type CreateVaultDraft,
  type CreateVaultGroupAssignment,
  type CreateVaultPasswords,
  type CreateVaultResult,
  type CreateVaultStepId,
  type PendingCreateGroupEffect,
  type VaultExportRequest,
  type VaultExportRun,
  type PlainRecordForget,
  type VaultGroup,
  type VaultGroupsUnavailable,
  type KdfCost,
  type StorageMode,
  kdfChangeToast,
  passwordChangeToast,
  type KdfChangeResult,
  type PasswordChangeFinishResult,
  type PasswordChangeResult,
  type ImportAnswers,
  type ImportBlockedReport,
  type ImportIntoChoice,
  leftOutReport,
  type VaultList,
  type VaultListItem,
  type VaultRuntimePatch,
  type DeleteMode,
  type VaultDeleteRequest,
  DEFAULT_DELETE_MODE,
  resolveVaultDisplayStatus,
  storageModeIsPlaintext,
  vaultEditAllowed,
  vaultRebuiltToast,
  backupExportedToast,
  backupsFollowLaterText,
  backupSavedToast,
  vaultRowJobWork,
  windowFailure,
  windowShowsFailure,
} from "@upriv/shared";
import {
  useBackupService,
  useDataFolderExportService,
  useJobService,
  useLogService,
  usePickedFolderGrants,
  useVaultGroupService,
  useVaultLifecycleService,
  useVaultSecurityService,
  useVaultService,
} from "@/platform/services";
import { shownPath } from "@/components/folder-list";
import { useAppSettingsContext } from "@/features/app/settings";
import type { DataFolderExportControls } from "@/features/app/data-folder-export";
import { useTranslation } from "@/i18n";
import { mobileErrorI18nKey, mobileErrorText } from "@/lib/errorMessages";
import {
  useBackupExportJob,
  useBackupMoveJob,
  useBackupsFollowJob,
  useDataFolderExportJob,
  useFileManagerSelector,
  useImportIntoJob,
  useOrphanedVaultJobs,
  usePasswordChangeJob,
  useReloadAfterCopies,
  useKdfChangeJob,
  useStorageChangeJob,
  useToast,
  useUnfinishedSweep,
  useVaultBackupJob,
  useDataFolderDelete,
  useDeleteQueue,
  useVaultExportJob,
  useVaultRebuildJob,
  type GroupSettings,
  type NewGroup,
  type KdfChangeOutcome,
  type KdfChangeTarget,
  type PasswordChangeOutcome,
  type PasswordChangeTarget,
  type StorageChangeOutcome,
  type StorageChangeTarget,
  useOverwrite,
  useDataFolderListing,
} from "@upriv/shared/react";
import { overwriteService } from "@/lib/rpc";
import { CONTROL_HEIGHT_MD, MAX_WIDTH_VAULT_LIST, spacing } from "@/theme/tokens";
import { useExportFolder } from "@/hooks/useExportFolder";
import { useKeepAwakeWhile } from "@/hooks/useKeepAwakeWhile";
import { createPickedFolderHold } from "@/lib/pickedFolderHold";
import { useVaultExportFolders } from "./useVaultExportFolders";
import { useVaultLifecycle } from "@/features/vaults/lifecycle";
import { useFileManager } from "@/features/vaults/file-manager";
import {
  claimPendingImport,
  contentImportsFilling,
  releaseClaimedImport,
  subscribeContentImportsFilling,
} from "@/platform/native/contentTreeImport";
import { useVaultListModals } from "./useVaultListModals";
import { useVaultListState } from "./useVaultListState";
import { flattenHierarchyRows, packRowsForBlocks } from "../lib/hierarchyRows";

const PAGE_PAD_H = spacing.md;
const NOTHING_BEYOND_ROWS: Omit<VaultList, "vaults"> = { takenNames: [], lettersLost: false };

/** A finished wizard's create, with what the person answered to its import so far. */
interface AskedCreate {
  result: CreateVaultResult;
  passwords: CreateVaultPasswords;
  answers: ImportAnswers;
}

export function useVaultListScreen() {
  const { t, dateFormat } = useTranslation();
  const vaultService = useVaultService();
  const vaultGroupService = useVaultGroupService();
  const lifecycleService = useVaultLifecycleService();
  const logService = useLogService();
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
  const insets = useSafeAreaInsets();
  const headerHeightFallback = insets.top + spacing.lg * 2 + CONTROL_HEIGHT_MD;
  const [measuredHeaderHeight, setMeasuredHeaderHeight] = useState<number | null>(null);
  const appHeaderHeight = measuredHeaderHeight ?? headerHeightFallback;
  const { width: windowWidth } = useWindowDimensions();
  const { toast, show, dismiss } = useToast();
  const {
    openFromVault,
    syncWithVaultList,
    purgeForVaultClose,
    flushWorkspaceSnapshot,
    refreshAll,
  } = useFileManager();

  const state = useVaultListState(listSearch, setListSearch);
  const modals = useVaultListModals();
  const { vaults, setVaults, groups, setGroups, setRefreshing } = state;
  /** Why the groups did not load; `null` once a list of them landed. */
  const [groupsUnavailable, setGroupsUnavailable] = useState<VaultGroupsUnavailable | null>(null);
  const groupsRef = useRef(groups);
  const pendingCreatesRef = useRef<Map<string, VaultListItem>>(new Map());
  const pendingCreateGroupsRef = useRef<Map<string, PendingCreateGroupEffect>>(new Map());
  groupsRef.current = groups;
  const {
    setCreateOpen,
    setCreateDraft,
    setCreateStep,
    lifecycleRequest,
    setLifecycleRequest,
    setSettingsVault,
    setSettingsArea,
    vaultInfoVaultId,
    resetWorkspaceVaultId,
    setResetWorkspaceVaultId,
    deleteVaultId,
    setDeleteVaultId,
    exportVault,
    setExportVault,
    setBackupsVault,
    settingsGroup,
    setSettingsGroup,
    settingsGroupOpenRef,
    deleteGroup,
    setDeleteGroup,
  } = modals;
  const groupChangeGenRef = useRef(0);
  const vaultOrderGenRef = useRef(0);
  const jobs = useJobService();
  const overwrite = useOverwrite(jobs, overwriteService, t, show);
  const exportFolders = useVaultExportFolders();
  /** The vault the Export window shows now, read when an export settles. */
  const exportWindowVaultIdRef = useRef<string | null>(null);
  exportWindowVaultIdRef.current = exportVault?.id ?? null;
  /**
   * A readable export of the open window may have left its unfinished file in
   * the picked folder: the window says so until it closes.
   */
  const [exportFileLeft, setExportFileLeft] = useState(false);
  const vaultExport = useVaultExportJob(vaultService, jobs, {
    onExported: (written, target) => {
      const toast = vaultExportToast(target, written, t);
      show(toast.message, toast.durationMs ?? undefined);
      setExportVault(null);
    },
    onFailed: (error, target) => {
      if (shouldBumpDataFolderEpoch(error)) {
        setExportVault(null);
        void reportDataFolderIntegrityFailure(error);
        return;
      }
      const key = mobileErrorI18nKey(error, "vault.export.failed");
      // After a panic the job reports only the internal error, even if
      // the Android provider refused to remove the partial archive.
      const checkPartial =
        Platform.OS === "android" &&
        key === "error.internal" &&
        (target.format === "plain_zip" || target.archiveUnencrypted === true);
      // The open window says why, and keeps what was typed.
      if (windowShowsFailure(error, target.vaultId, exportWindowVaultIdRef.current)) {
        if (checkPartial || key === "error.plain_export_cleanup_failed") setExportFileLeft(true);
        return;
      }
      setExportVault(null);
      const message = mobileErrorText(error, t, "vault.export.failed");
      show(checkPartial ? message + " " + t("error.plain_export_cleanup_failed") : message);
    },
    onCancelled: () => {
      show(t("toast.vault_export_cancelled"));
      setExportVault(null);
    },
    onStopRefused: (error) => show(t(mobileErrorI18nKey(error, "error.job_not_stoppable"))),
  });
  const exportJob = vaultExport.job;
  // The Export window follows its vault's export while one runs.
  const shownExportJob = exportJob && exportVault?.id === exportJob.vaultId ? exportJob : null;
  const exportRun: VaultExportRun | null = shownExportJob
    ? {
        format: shownExportJob.format,
        archiveUnencrypted: shownExportJob.archiveUnencrypted,
        startedAt: shownExportJob.startedAt,
        progress: shownExportJob.progress,
        stoppingSince: shownExportJob.stoppingSince,
      }
    : null;

  const sortMode = settings.ui.vault_list_sort;
  const sortDirection = settings.ui.vault_list_sort_direction;
  const viewMode = settings.ui.vault_list_view;
  const showHidden = settings.ui.always_show_hidden_vaults || showHiddenVaultsSession;
  const searchActive = listSearch.trim().length > 0;
  const vaultListShowDrag = settings.ui.vault_list_show_drag !== false && !searchActive;
  const showHeaderMore = settings.ui.vault_list_show_header_more_button !== false;
  const showGroupSettings = settings.ui.vault_list_show_group_settings_button !== false;
  const vaultListAllowDragIntoGroup =
    settings.ui.vault_list_allow_drag_into_group !== false && !searchActive;
  const canReorder =
    vaultListShowDrag && canReorderVaultList({ mode: sortMode, direction: sortDirection });

  /** What the last list answer says besides its rows. */
  const [{ takenNames: otherTakenNames, lettersLost }, setBeyondRows] =
    useState<Omit<VaultList, "vaults">>(NOTHING_BEYOND_ROWS);
  const takenNames = useMemo(
    () => [...vaultNamesTaken(vaults), ...otherTakenNames],
    [otherTakenNames, vaults],
  );
  const existingOrders = useMemo(() => vaults.map((vault) => vault.order ?? 0), [vaults]);

  const dataFolderExportService = useDataFolderExportService();
  const {
    job: dataFolderExportJob,
    failure: dataFolderExportFailure,
    clearFailure: clearDataFolderExportFailure,
    start: startDataFolderExport,
    stop: stopDataFolderExport,
  } = useDataFolderExportJob(dataFolderExportService, jobs, {
    onExported: (written) => {
      show(t("toast.data_folder_exported", { name: fileNameOfPath(written.path) }));
    },
    onFailed: (error) => {
      if (shouldBumpDataFolderEpoch(error)) {
        void reportDataFolderIntegrityFailure(error);
        return;
      }
      // The Data folder window says why in the card of the choice it copied.
      if (!modals.dataFolderOpen) {
        show(t(mobileErrorI18nKey(error, "toast.data_folder_export_failed")));
      }
    },
    onCancelled: () => {
      show(t("toast.data_folder_export_cancelled"));
    },
    onStopRefused: (error) => show(t(mobileErrorI18nKey(error, "error.job_not_stoppable"))),
  });

  const openCreate = useCallback(
    (draft: CreateVaultDraft | null = null, step: CreateVaultStepId | null = null) => {
      // A new vault would land beside a data-folder copy in progress. Core refuses it too.
      if (dataFolderExportJob) {
        show(t("error.data_folder_exporting"));
        return;
      }
      setCreateDraft(draft);
      setCreateStep(step);
      setCreateOpen(true);
    },
    [dataFolderExportJob, setCreateDraft, setCreateOpen, setCreateStep, show, t],
  );

  const closeCreate = useCallback(() => {
    setCreateOpen(false);
    setCreateDraft(null);
    setCreateStep(null);
  }, [setCreateDraft, setCreateOpen, setCreateStep]);
  const vaultInfoVault = useMemo(
    () => vaults.find((vault) => vault.id === vaultInfoVaultId) ?? null,
    [vaults, vaultInfoVaultId],
  );
  const deleteVault = useMemo(
    () => vaults.find((vault) => vault.id === deleteVaultId) ?? null,
    [vaults, deleteVaultId],
  );
  // The list row is the truth: a close or a recovery changes it while the window is up.
  const settingsVaultId = modals.settingsVault?.id ?? null;
  const settingsVault = useMemo(
    () => vaults.find((vault) => vault.id === settingsVaultId) ?? null,
    [vaults, settingsVaultId],
  );
  const backupsVaultId = modals.backupsVault?.id ?? null;
  const backupsVault = useMemo(
    () => vaults.find((vault) => vault.id === backupsVaultId) ?? null,
    [vaults, backupsVaultId],
  );

  const hierarchyRows = useMemo(() => {
    return applyVaultListHierarchySort(
      vaults,
      groups,
      {
        mode: sortMode,
        direction: sortDirection,
      },
      { showHiddenVaults: showHidden },
    );
  }, [vaults, groups, showHidden, sortMode, sortDirection]);

  const displayRows = useMemo(
    () => filterVaultListRowsBySearch(hierarchyRows, listSearch),
    [hierarchyRows, listSearch],
  );
  const displayRowsRef = useRef(displayRows);
  displayRowsRef.current = displayRows;

  const searchNoMatches = searchActive && displayRows.length === 0 && hierarchyRows.length > 0;

  const flatRows = useMemo(() => flattenHierarchyRows(displayRows), [displayRows]);

  const visibleVaults = useMemo(
    () => filterVisibleVaults(vaults, showHidden),
    [showHidden, vaults],
  );

  const sessionWritesRef = useRef(new Map<string, number>());
  const settingsPersistVaultIdsRef = useRef(new Set<string>());
  const blockOpenVaultIdsRef = useRef(new Set<string>());
  const prevDataFolderEpochRef = useRef(dataFolderEpoch);
  const dataFolderEpochRef = useRef(dataFolderEpoch);
  dataFolderEpochRef.current = dataFolderEpoch;

  const setVaultRuntimeState = useCallback(
    (vaultId: string, patch: VaultRuntimePatch) => {
      sessionWritesRef.current.set(vaultId, Date.now());
      setVaults((prev) =>
        prev.map((vault) => (vault.id === vaultId ? { ...vault, ...patch } : vault)),
      );
    },
    [setVaults],
  );

  /** The row follows the storage value a change sealed, or an open reset. */
  const setVaultStorageMode = useCallback(
    (vaultId: string, storageMode: StorageMode) => {
      setVaults((prev) =>
        prev.map((vault) =>
          vault.id === vaultId ? applyVaultStorageMode(vault, storageMode) : vault,
        ),
      );
    },
    [setVaults],
  );

  /** A close or Back up now answered whether zips of the vault are recorded outside the data folder. */
  const setVaultOutsideBackups = useCallback(
    (vaultId: string, outsideBackups: boolean) => {
      setVaults((prev) => withOutsideBackups(prev, vaultId, outsideBackups));
    },
    [setVaults],
  );

  /** Reloads in flight: `refreshing` stays on until the last one settles. */
  const reloadsInFlightRef = useRef(0);

  /**
   * Read the rows and the groups, and show them while their data folder is
   * the one in use and they are still `wanted`.
   */
  const load = useCallback(
    async (wanted: () => boolean = () => true): Promise<VaultListItem[]> => {
      reloadsInFlightRef.current += 1;
      setRefreshing(true);
      const fetchStartedAt = Date.now();
      const epochAtStart = dataFolderEpochRef.current;
      try {
        // The groups load on their own: a failure there never stops the vault list.
        const groupsRead = vaultGroupService.list().then(
          (listed) => ({ listed }),
          (error: unknown) => ({ error }),
        );
        const { vaults: list, ...beyondRows } = await vaultService.listVaults();
        const groupsAnswer = await groupsRead;
        if (dataFolderEpochRef.current !== epochAtStart || !wanted()) return [];
        for (const row of list) {
          pendingCreatesRef.current.delete(row.id);
        }
        setBeyondRows(beyondRows);
        setVaults((current) =>
          mergeVaultListSnapshot(
            current,
            mergePendingCreatingVaults(list, [...pendingCreatesRef.current.values()]),
            sessionWritesRef.current,
            fetchStartedAt,
          ),
        );
        if ("error" in groupsAnswer) {
          // Every vault shows without its group, and the list says why: a newer
          // Upriv's file has its own line; another error toasts.
          setGroups(mergePendingCreatingGroups([], pendingCreateGroupsRef.current.values()));
          const why = vaultGroupsUnavailable(groupsAnswer.error);
          setGroupsUnavailable(why);
          if (why === "failed") {
            show(t(mobileErrorI18nKey(groupsAnswer.error, "toast.refresh_failed")));
          }
        } else if (settingsGroupOpenRef.current) {
          show(t("toast.groups_refresh_blocked_settings"));
        } else {
          setGroups(
            mergePendingCreatingGroups(
              groupsAnswer.listed,
              pendingCreateGroupsRef.current.values(),
            ),
          );
          setGroupsUnavailable(null);
        }
        return list;
      } finally {
        reloadsInFlightRef.current -= 1;
        if (reloadsInFlightRef.current === 0) setRefreshing(false);
      }
    },
    [
      setGroups,
      setRefreshing,
      setVaults,
      settingsGroupOpenRef,
      show,
      t,
      vaultGroupService,
      vaultService,
    ],
  );

  const reload = useCallback(async (): Promise<VaultListItem[]> => {
    const epochAtStart = dataFolderEpochRef.current;
    try {
      return await load();
    } catch (error) {
      if (dataFolderEpochRef.current !== epochAtStart) {
        // The data folder changed under this reload; the new one loads on its own.
      } else if (shouldBumpDataFolderEpoch(error)) {
        void reportDataFolderIntegrityFailure(error);
      } else {
        show(t(mobileErrorI18nKey(error, "toast.refresh_failed")));
      }
      return [];
    }
  }, [load, reportDataFolderIntegrityFailure, show, t]);

  /** Read the rows again from core: a change, a delete, or a close moved a row's keys, state, or session. */
  const reloadVaults = useCallback(() => void reload(), [reload]);

  const lifecycle = useVaultLifecycle({
    vaults,
    setVaultRuntimeState,
    lifecycleRequest,
    setLifecycleRequest,
    showToast: show,
    dismissToast: dismiss,
    onDiscardWorkspace: purgeForVaultClose,
    onFlushWorkspace: flushWorkspaceSnapshot,
    onOpenFileManager: openFromVault,
    settingsPersistVaultIdsRef,
    blockOpenVaultIdsRef,
    onStorageReset: (vaultId) => setVaultStorageMode(vaultId, "encrypted"),
    onOutsideBackups: setVaultOutsideBackups,
    reloadVaults,
  });

  /** The reload the person asked for (Refresh, or a pull), shared while it runs. */
  const userRefreshRef = useRef<Promise<VaultListItem[]> | null>(null);

  useUnfinishedSweep(vaultService, settingsOnDisk, dataFolderEpoch, {
    nameOf: (id) => vaultsRef.current.find((vault) => vault.id === id)?.displayName ?? id,
    reload: () => void reload(),
    show,
    t,
  });

  /**
   * Refresh from the menu or a pull: sync open vaults' unlocked folders and
   * mounted file managers, then reload the vault list and groups. A second ask
   * while one runs joins it, so a pull during Refresh does not run twice.
   */
  const refresh = useCallback((): Promise<VaultListItem[]> => {
    if (!userRefreshRef.current) {
      const openPlainIds = vaultsRef.current
        .filter(
          (vault) =>
            storageModeIsPlaintext(vault.storageMode) &&
            resolveVaultDisplayStatus(vault) === "open",
        )
        .map((vault) => vault.id);
      reloadsInFlightRef.current += 1;
      setRefreshing(true);
      userRefreshRef.current = refreshAll(openPlainIds)
        .catch(() => undefined)
        .then(() => reload())
        .finally(() => {
          reloadsInFlightRef.current -= 1;
          if (reloadsInFlightRef.current === 0) setRefreshing(false);
          userRefreshRef.current = null;
        });
    }
    return userRefreshRef.current;
  }, [refreshAll, reload, setRefreshing]);

  /** Drop plain-text folders on record; their files stay where they are. */
  const forgetPlainRecord = useCallback(
    (vault: VaultListItem, forget: PlainRecordForget) => {
      void lifecycleService
        .forgetPlainRecord(vault.id, forget)
        .then(() => refresh())
        .catch((error: unknown) => {
          show(t(mobileErrorI18nKey(error, "toast.plain_record_forget_failed")));
        });
    },
    [lifecycleService, refresh, show, t],
  );

  useEffect(() => {
    if (prevDataFolderEpochRef.current === dataFolderEpoch) return;
    prevDataFolderEpochRef.current = dataFolderEpoch;
    sessionWritesRef.current.clear();
    pendingCreatesRef.current.clear();
    pendingCreateGroupsRef.current.clear();
    setVaults([]);
    setGroups([]);
    setGroupsUnavailable(null);
    setBeyondRows(NOTHING_BEYOND_ROWS);
  }, [dataFolderEpoch, setGroups, setVaults]);

  const loadRef = useRef(load);
  loadRef.current = load;
  const listing = useDataFolderListing();
  useEffect(() => {
    if (!listing) return;
    let current = true;
    loadRef.current(() => current).then(listing.done, listing.failed);
    return () => {
      current = false;
    };
  }, [listing]);

  useEffect(() => {
    syncWithVaultList(vaults);
  }, [syncWithVaultList, vaults]);

  const securityService = useVaultSecurityService();
  const vaultName = (vaultId: string) =>
    vaults.find((vault) => vault.id === vaultId)?.displayName ?? vaultId;
  const changeSeqRef = useRef(0);
  /** The settings window shows this screen of the vault, so it shows a failure itself. */
  const settingsShows = (vaultId: string, area: "password" | "kdf" | "storage") =>
    modals.settingsVault?.id === vaultId && modals.settingsArea === area;
  /** A change was made or stopped: its window closes, and a toast says what it did. */
  const changeEnded = (vaultId: string, area: "password" | "kdf" | "storage", message: string) => {
    if (settingsShows(vaultId, area)) {
      setSettingsVault(null);
      setSettingsArea(null);
    }
    show(message, 8000);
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
        show(mobileErrorText(error, t, "error.settings_save_failed"));
      }
      reloadVaults();
    },
    onCancelled: (target) => passwordEnded(target, null),
    onStopRefused: (error) => show(t(mobileErrorI18nKey(error, "error.job_not_stoppable"))),
  });
  const passwordJob = passwordChange.job;
  const [kdfOutcome, setKdfOutcome] = useState<KdfChangeOutcome | null>(null);
  const kdfEnded = (target: KdfChangeTarget, result: KdfChangeResult | null) => {
    setKdfOutcome({ ...target, error: null, seq: ++changeSeqRef.current });
    changeEnded(target.vaultId, "kdf", kdfChangeToast(result, vaultName(target.vaultId), t));
    reloadVaults();
  };
  const kdfChange = useKdfChangeJob(securityService, jobs, {
    onChanged: (result, target) => {
      handleKdfSaved(target.vaultId, target.kdf);
      kdfEnded(target, result);
    },
    onFailed: (error, target) => {
      setKdfOutcome({ ...target, error, seq: ++changeSeqRef.current });
      if (!settingsShows(target.vaultId, "kdf")) {
        show(mobileErrorText(error, t, "error.settings_save_failed", { lower: true }));
      }
      reloadVaults();
    },
    onCancelled: (target) => kdfEnded(target, null),
    onStopRefused: (error) => show(t(mobileErrorI18nKey(error, "error.job_not_stoppable"))),
  });
  const kdfJob = kdfChange.job;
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
      setVaultStorageMode(target.vaultId, result.storage.mode);
      storageEnded(target, "toast.storage_changed");
    },
    onFailed: (error, target) => {
      setStorageOutcome({ ...target, error, seq: ++changeSeqRef.current });
      if (!settingsShows(target.vaultId, "storage")) {
        show(mobileErrorText(error, t, "error.settings_save_failed"));
      }
      reloadVaults();
    },
    onCancelled: (target) => storageEnded(target, "toast.storage_change_stopped"),
    onStopRefused: (error) => show(t(mobileErrorI18nKey(error, "error.job_not_stoppable"))),
  });
  const storageJob = storageChange.job;
  const rebuild = useVaultRebuildJob(securityService, jobs, {
    onRebuilt: (result, { vaultId }, password) => {
      // The header and the index are sealed and recorded: the vault is closed, not in recovery.
      setVaultRuntimeState(vaultId, { session: null, autoClosed: false });
      show(vaultRebuiltToast(result, vaultName(vaultId), t));
      reloadVaults();
      // Ready to use: it opens with the password the rebuild ran with. The
      // rebuild no longer holds it, though the list has not drawn that yet.
      if (!password) return;
      blockOpenVaultIdsRef.current.delete(vaultId);
      lifecycle.openWithPassword(vaultId, password);
    },
    onFailed: (error) => show(mobileErrorText(error, t, "toast.vault_rebuild_failed")),
    onCancelled: () => show(t("error.job_stopped")),
    onStopRefused: (error) => show(t(mobileErrorI18nKey(error, "error.job_not_stoppable"))),
  });
  const rebuildJob = rebuild.job;
  const backupService = useBackupService();
  const [backupListRefresh, setBackupListRefresh] = useState(0);
  /** The Delete now that waits for its confirmation, from the row's More options. */
  const [deleteNowAsk, setDeleteNowAsk] = useState<string | null>(null);
  // The Backups window reads its list again, and the rows their outside
  // backups (`outsideBackups`), once a delete or a move of backups ends.
  const backupsChanged = () => {
    setBackupListRefresh((token) => token + 1);
    reloadVaults();
  };
  // No quit window on a phone: waiting deletes go with the app, having
  // touched nothing, so the queue never pauses.
  const dataFolderDelete = useDataFolderDelete();
  const deletes = useDeleteQueue(
    vaultService,
    backupService,
    jobs,
    {
      onDone: (done) => {
        const name = done.item.displayName;
        if (done.kind === "vault") {
          const params = { name, folder: shownPath(done.outcome.folder ?? "") };
          show(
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
        show(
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
          show(t(mobileErrorI18nKey(error, "toast.backup_delete_failed")));
          backupsChanged();
        } else {
          show(t(mobileErrorI18nKey(error, "error.unexpected")));
          reloadVaults();
        }
      },
      onStopped: (item) => {
        if (item.kind === "backups") {
          show(t("toast.backups_delete_stopped", { name: item.displayName }));
          backupsChanged();
        } else {
          show(t("toast.vault_delete_stopped", { name: item.displayName }));
          reloadVaults();
        }
      },
    },
    { paused: false, dataFolderEpoch, blocked: dataFolderDelete.busy },
  );
  const deletePipeline = deletes.pipeline;
  const runningDelete = deletes.running;
  const {
    cancel: cancelDelete,
    deleteNow: deleteNowRunning,
    enqueue: enqueueDelete,
    waiting: waitingDeletes,
  } = deletes;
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
  /**
   * What the imports of new vaults asked, each until its window is closed: a
   * create that was queued may ask while another's window is open. Its row
   * stays, as creating, until the person answers, and its file or folder with
   * it.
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
  /** The vault whose Import into vault window is open. */
  const [importIntoVaultId, setImportIntoVaultId] = useState<string | null>(null);
  /** An import into a vault the walk refused, until its window is closed. */
  const [refusedImportInto, setRefusedImportInto] = useState<ImportBlockedReport | null>(null);
  /** Runs that import again without the refused items. It holds the password, so it is no state. */
  const importIntoLeaveOutRef = useRef<(() => boolean) | null>(null);
  /**
   * The grant of the picked folder an import into a vault reads, from Import
   * until nothing of that import needs it: it ended, or the person answered
   * its blocked items. The window holds the folder it shows on its own.
   */
  const pickedFolderGrants = usePickedFolderGrants();
  const [importIntoSource] = useState(() => createPickedFolderHold(pickedFolderGrants));
  useEffect(() => () => importIntoSource.clear(), [importIntoSource]);
  const closeImportInto = (vaultId: string) =>
    setImportIntoVaultId((current) => (current === vaultId ? null : current));
  // The vault's rows and its Backups window change once the import closes it.
  const importIntoSettled = () => {
    importIntoSource.clear();
    setBackupListRefresh((token) => token + 1);
    reloadVaults();
  };
  /** What the import questions' window shows. An import that asks goes first; the files an import left out wait their turn. */
  const importBlockedReport = askedImport ?? refusedImportInto ?? leftOutImports[0] ?? null;
  const importIntoErrorText = (error: unknown) =>
    importSpaceShortText(error, t) ?? mobileErrorText(error, t);
  const importInto = useImportIntoJob(vaultService, lifecycleService, jobs, {
    onImported: (result, target) => {
      if (result.storageReset) setVaultStorageMode(target.vaultId, "encrypted");
      show(importedIntoText(result, target.vaultName, t), 8000);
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
        importIntoSource.clear();
        closeImportInto(target.vaultId);
        void reportDataFolderIntegrityFailure(error);
        return;
      }
      // The open window says why, and keeps what was typed and chosen.
      if (!windowShowsFailure(error, target.vaultId, importIntoVaultId)) {
        closeImportInto(target.vaultId);
        show(importIntoErrorText(error), 8000);
      }
      importIntoSettled();
    },
    onCancelled: (target) => {
      show(t("toast.import_into_stopped_nothing", { name: target.vaultName }));
      closeImportInto(target.vaultId);
      importIntoSettled();
    },
    onStopRefused: (error) => show(t(mobileErrorI18nKey(error, "error.job_not_stoppable"))),
  });
  const importIntoJob = importInto.job;
  /** Start the import the window chose. False, with a toast, while another runs. */
  const startImportInto = (vault: VaultListItem, choice: ImportIntoChoice, password: string) => {
    const target = {
      vaultId: vault.id,
      vaultName: vault.displayName,
      sourceName: choice.source.name,
    };
    if (!importInto.importInto(target, choice, password)) {
      show(t("toast.import_into_busy"));
      return false;
    }
    importIntoSource.pick(choice.source.path);
    return true;
  };
  /** The new vaults a picked folder's import fills, made and taking files. */
  const contentImportsFillingIds = useSyncExternalStore(
    subscribeContentImportsFilling,
    contentImportsFilling,
  );
  const backupJob = useVaultBackupJob(
    backupService,
    jobs,
    {
      onSaved: (vaultId, saved) => {
        setVaultOutsideBackups(vaultId, saved.outsideBackups);
        const name = vaults.find((vault) => vault.id === vaultId)?.displayName ?? vaultId;
        const toast = backupSavedToast(saved, name, t);
        show(toast.message, toast.durationMs);
        setBackupListRefresh((token) => token + 1);
      },
      onFailed: (_vaultId, error) => {
        if (shouldBumpDataFolderEpoch(error)) {
          void reportDataFolderIntegrityFailure(error);
          return;
        }
        show(t(mobileErrorI18nKey(error, "toast.backup_now_failed")));
      },
      onCancelled: () => show(t("toast.backup_now_cancelled")),
      onStopRefused: (_vaultId, error) =>
        show(t(mobileErrorI18nKey(error, "error.job_not_stoppable"))),
    },
    { dataFolderEpoch },
  );
  const waitingBackups = backupJob.waiting;
  // The data folder export holds every vault: none may open until it ends. A
  // delete in the queue, running or waiting, holds its vault too, and so does
  // an import into it.
  blockOpenVaultIdsRef.current = new Set(
    [
      exportJob?.vaultId,
      passwordJob?.vaultId,
      kdfJob?.vaultId,
      storageJob?.vaultId,
      rebuildJob?.vaultId,
      backupJob.job?.vaultId,
      ...waitingBackups.map((item) => item.vaultId),
      importIntoJob?.vaultId,
      ...deletePipeline.deletingVaultIds,
      ...deletePipeline.deletingBackupsVaultIds,
      ...(dataFolderExportJob ? vaults.map((vault) => vault.id) : []),
    ].filter((id): id is string => id != null),
  );

  useEffect(() => {
    if (!lifecycleRequest || !blockOpenVaultIdsRef.current.has(lifecycleRequest.vaultId)) return;
    setLifecycleRequest(null);
  }, [
    backupJob.job,
    waitingBackups,
    dataFolderExportJob,
    deletePipeline,
    exportJob,
    importIntoJob,
    lifecycleRequest,
    passwordJob,
    rebuildJob,
    setLifecycleRequest,
    storageJob,
    kdfJob,
  ]);

  const backupExportFolder = useExportFolder(t("modal.backup.export_picker_title"));
  const backupExport = useBackupExportJob(backupService, jobs, {
    onExported: (written) => {
      const toast = backupExportedToast(written, t);
      show(toast.message, toast.durationMs);
    },
    onFailed: (error) => {
      if (shouldBumpDataFolderEpoch(error)) {
        void reportDataFolderIntegrityFailure(error);
        return;
      }
      show(t(mobileErrorI18nKey(error, "toast.backup_export_failed")));
    },
    onCancelled: () => {
      show(t("toast.backup_export_cancelled"));
    },
    onStopRefused: (error) => show(t(mobileErrorI18nKey(error, "error.job_not_stoppable"))),
  });
  const backupMove = useBackupMoveJob(backupService, jobs, {
    onMoved: (count) => {
      show(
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
      show(t(mobileErrorI18nKey(error, "modal.backup.move_failed")));
    },
    onCancelled: () => {
      show(t("toast.backup_move_stopped"));
    },
    onStopRefused: (error) => show(t(mobileErrorI18nKey(error, "error.job_not_stoppable"))),
    onEnded: backupsChanged,
  });
  const backupsFollowEnded = (waiting: readonly string[]) => {
    backupsChanged();
    const later = backupsFollowLaterText(waiting, t, shownPath);
    if (later) show(later, 8000);
  };
  const backupsFollow = useBackupsFollowJob(
    backupService,
    jobs,
    {
      onEnded: backupsFollowEnded,
      onFailed: (error, waiting) => {
        if (shouldBumpDataFolderEpoch(error)) void reportDataFolderIntegrityFailure(error);
        else backupsFollowEnded(waiting);
      },
      onStopRefused: (error) => show(t(mobileErrorI18nKey(error, "error.job_not_stoppable"))),
    },
    { paused: false, dataFolderEpoch },
  );

  const backupNowJob = backupJob.job;
  const importIntoCloseBackup = importInto.closeBackup;
  const ownIngestVaultIds = useMemo(
    () => [
      ...lifecycle.creatingVaultIds,
      ...askedImports.map((asked) => asked.vaultId),
      ...lifecycle.importingVaultIds,
      ...contentImportsFillingIds.filter((id) => lifecycle.creatingVaultIds.includes(id)),
      ...(importIntoJob ? [importIntoJob.vaultId] : []),
    ],
    [
      askedImports,
      contentImportsFillingIds,
      importIntoJob,
      lifecycle.creatingVaultIds,
      lifecycle.importingVaultIds,
    ],
  );
  const orphanedJobs = useOrphanedVaultJobs(vaults, ownIngestVaultIds, jobs, {
    onJobEnded: reloadVaults,
    onStopRefused: (error) => show(t(mobileErrorI18nKey(error, "error.job_not_stoppable"))),
  });
  const pipelineStatus = useMemo(() => {
    const rowWork = new Map([...orphanedJobs.rowWork, ...lifecycle.rowWork]);
    for (const job of [
      exportJob,
      passwordJob,
      kdfJob,
      storageJob,
      rebuildJob,
      backupNowJob,
      importIntoJob,
    ]) {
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
    if (importIntoCloseBackup) {
      rowWork.set(
        importIntoCloseBackup.vaultId,
        vaultRowJobWork({
          startedAt: importIntoCloseBackup.startedAt,
          stoppable: importIntoCloseBackup.progress?.stoppable ?? true,
          stoppingSince: importIntoCloseBackup.stoppingSince,
        }),
      );
    }
    // A waiting delete's row cancels it; the running one has no row Stop:
    // Delete now, in More options, ends it early.
    for (const [vaultId, work] of deletePipeline.rowWork) rowWork.set(vaultId, work);
    return {
      openingVaultIds: [...lifecycle.openingVaultIds],
      closingVaultIds: [...lifecycle.closingVaultIds],
      rotatingVaultIds: [
        ...(lifecycle.rotatingVaultIds ?? []),
        ...(importInto.rotatingId ? [importInto.rotatingId] : []),
      ],
      erasingVaultIds: [...lifecycle.erasingVaultIds],
      backingUpVaultIds: [...lifecycle.backingUpVaultIds],
      exportingVaultIds: exportJob ? [exportJob.vaultId] : [],
      // A password change writing its Back up first zip, or an import's close
      // writing its backup, shows as backing up.
      backupJobVaultIds: [
        ...(backupNowJob ? [backupNowJob.vaultId] : []),
        ...waitingBackups.map((item) => item.vaultId),
        ...(changeBackupVaultId !== null ? [changeBackupVaultId] : []),
        ...(importIntoCloseBackup ? [importIntoCloseBackup.vaultId] : []),
      ],
      backupCopyVaultIds: [
        ...[backupExport.job, backupMove.job].flatMap((job) => (job ? [job.vaultId] : [])),
        ...backupsFollow.work.keys(),
      ],
      backupsFollowing: backupsFollow.work,
      recoveringVaultIds: [lifecycle.plainLeftoverRemoveJob, rebuildJob].flatMap((job) =>
        job ? [job.vaultId] : [],
      ),
      passwordChangeVaultIds: passwordJob ? [passwordJob.vaultId] : undefined,
      kdfChangeVaultIds: kdfJob ? [kdfJob.vaultId] : undefined,
      storageChangeVaultIds: storageJob ? [storageJob.vaultId] : undefined,
      deletingVaultIds: deletePipeline.deletingVaultIds,
      deletingBackupsVaultIds: deletePipeline.deletingBackupsVaultIds,
      overwritingDeleteVaultIds: deletePipeline.overwritingDeleteVaultIds,
      deleteNowVaultIds: deletePipeline.deleteNowVaultIds,
      // A create that asked waits for its window's answer, still creating.
      creatingVaultIds: [
        ...lifecycle.creatingVaultIds,
        ...askedImports.map((asked) => asked.vaultId),
      ],
      // A create reads Importing… once its vault is made and files go in: a
      // core import says so by its job's step, a picked folder's import by
      // its mark. An import into a vault reads Importing… from its start.
      importingVaultIds: [
        ...lifecycle.importingVaultIds,
        ...contentImportsFillingIds.filter((id) => lifecycle.creatingVaultIds.includes(id)),
        ...(importIntoJob && importIntoCloseBackup?.vaultId !== importIntoJob.vaultId
          ? [importIntoJob.vaultId]
          : []),
      ],
      importIntoVaultIds: importIntoJob ? [importIntoJob.vaultId] : undefined,
      queuedVaultIds: [...lifecycle.queuedVaultIds],
      queuedOpenVaultIds: [...lifecycle.queuedOpenVaultIds],
      closeNowVaultIds: lifecycle.closeNowVaultIds,
      dataFolderExporting: dataFolderExportJob !== null,
      rowWork,
    };
  }, [
    lifecycle.backingUpVaultIds,
    lifecycle.closeNowVaultIds,
    lifecycle.closingVaultIds,
    lifecycle.creatingVaultIds,
    lifecycle.rotatingVaultIds,
    lifecycle.erasingVaultIds,
    lifecycle.importingVaultIds,
    lifecycle.plainLeftoverRemoveJob,
    lifecycle.rowWork,
    orphanedJobs.rowWork,
    askedImports,
    backupExport.job,
    backupMove.job,
    backupsFollow.work,
    backupNowJob,
    waitingBackups,
    changeBackup,
    importInto.rotatingId,
    changeBackupVaultId,
    contentImportsFillingIds,
    dataFolderExportJob,
    exportJob,
    importIntoCloseBackup,
    importIntoJob,
    lifecycle.openingVaultIds,
    lifecycle.queuedOpenVaultIds,
    lifecycle.queuedVaultIds,
    deletePipeline,
    passwordJob,
    rebuildJob,
    storageJob,
    kdfJob,
  ]);

  /** Stop the work a row shows, whichever owner runs it, or cancel its waiting backup or delete. */
  const { stopVaultWork } = lifecycle;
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
      if (lifecycle.closeBackup?.vaultId === vaultId)
        return lifecycle.hurryRunningClose(vaultId, true);
      if (exportJob?.vaultId === vaultId) vaultExport.stop();
      else if (passwordJob?.vaultId === vaultId) passwordChange.stop();
      else if (kdfJob?.vaultId === vaultId) kdfChange.stop();
      else if (storageJob?.vaultId === vaultId) storageChange.stop();
      else if (rebuildJob?.vaultId === vaultId) rebuild.stop();
      else if (backupNowJob?.vaultId === vaultId) backupJob.stop();
      else if (importIntoCloseBackup?.vaultId === vaultId) importInto.stopBackup();
      else if (importIntoJob?.vaultId === vaultId) importInto.stop();
      else if (!orphanedJobs.stop(vaultId)) stopVaultWork(vaultId);
    },
    [
      changeBackupVaultId,
      lifecycle,
      backupJob,
      waitingBackups,
      backupNowJob,
      cancelDelete,
      deletePipeline,
      exportJob,
      importIntoCloseBackup,
      importInto,
      importIntoJob,
      orphanedJobs,
      passwordChange,
      passwordJob,
      rebuild,
      rebuildJob,
      stopVaultWork,
      storageChange,
      storageJob,
      kdfChange,
      kdfJob,
      vaultExport,
      waitingDeletes,
    ],
  );

  /**
   * Rebuild the lost index of the vault the unlock window shows, with the
   * password typed there. The list owns the rebuild, so the window closes.
   */
  const { lifecycleVault, cancelLifecycle } = lifecycle;
  const rebuildFromUnlock = useCallback(
    (password: string) => {
      if (!lifecycleVault) return;
      if (!rebuild.rebuild(lifecycleVault.id, password)) {
        show(t("toast.vault_rebuild_busy"));
        return;
      }
      cancelLifecycle();
    },
    [cancelLifecycle, lifecycleVault, rebuild, show, t],
  );

  /** A file manager import runs in some vault. */
  const importingFiles = useFileManagerSelector((state) =>
    Object.values(state.entries).some((entry) => entry.importInFlight),
  );
  // Jobs, closes, and imports keep the phone awake until the last one ends.
  useKeepAwakeWhile(
    overwrite.job !== null ||
      pipelineStatus.rowWork.size > 0 ||
      pipelineStatus.closingVaultIds.length > 0 ||
      backupExport.job !== null ||
      backupMove.job !== null ||
      backupsFollow.work.size > 0 ||
      dataFolderExportJob !== null ||
      importingFiles,
    "upriv-vault-work",
  );

  const canDeleteDataFolder = dataFolderCanDeleteInUse(vaults, pipelineStatus, {
    dataFolderExporting: dataFolderExportJob !== null,
    dataFolderDeleting: dataFolderDelete.busy,
    fileManagerImporting: importingFiles,
    deleteQueueBusy: deletes.running !== null || deletes.waiting.length > 0,
  });
  // On a phone every export holds every vault, whichever data folder it copies.
  const dataFolderExportCanStart = dataFolderCanExport(vaults, pipelineStatus);
  const dataFolderExportControls = useMemo<DataFolderExportControls | undefined>(
    () =>
      dataFolderExportService
        ? {
            canStart: dataFolderExportCanStart,
            job: dataFolderExportJob,
            failure: dataFolderExportFailure,
            clearFailure: clearDataFolderExportFailure,
            onStart: (target, destDir, name, include) =>
              dataFolderExportCanStart && startDataFolderExport(target, destDir, name, include),
            onStop: stopDataFolderExport,
          }
        : undefined,
    [
      clearDataFolderExportFailure,
      dataFolderExportCanStart,
      dataFolderExportFailure,
      dataFolderExportJob,
      dataFolderExportService,
      startDataFolderExport,
      stopDataFolderExport,
    ],
  );

  const { start: startBackupExport } = backupExport;
  const handleBackupExport = useCallback(
    (keys: readonly string[], destDir: string) => {
      if (backupsVaultId !== null) startBackupExport(backupsVaultId, keys, destDir);
    },
    [backupsVaultId, startBackupExport],
  );
  const { start: startBackupMove } = backupMove;
  const handleBackupMove = useCallback(
    (keys: readonly string[], destDir: string) => {
      if (backupsVaultId !== null && !startBackupMove(backupsVaultId, keys, destDir)) {
        show(t("toast.backup_move_busy"));
      }
    },
    [backupsVaultId, show, startBackupMove, t],
  );
  const handleBackupExportBusy = useCallback(() => {
    show(t("toast.backup_export_busy"));
  }, [show, t]);

  const backupWriteJob = backupJob.forVault(backupsVaultId);
  const closeBackup = lifecycle.closeBackup;
  // The backup a close writes for the vault whose Backups window is open: a
  // close's, with its Close now, or the close an import into it ends with.
  const lifecycleCloseBackup =
    closeBackup !== null && closeBackup.vaultId === backupsVaultId
      ? {
          ...closeBackup,
          stoppingSince:
            lifecycle.backupStop?.id === closeBackup.vaultId
              ? lifecycle.backupStop.at
              : (lifecycle.closeNowAskedAt.get(closeBackup.vaultId) ?? null),
        }
      : null;
  const importCloseBackup =
    importInto.closeBackup !== null && importInto.closeBackup.vaultId === backupsVaultId
      ? importInto.closeBackup
      : null;
  const backupCloseBackup = lifecycleCloseBackup ?? importCloseBackup;
  const backupChangeBackup =
    changeBackup !== null && changeBackup.vaultId === backupsVaultId ? changeBackup : null;
  const closeBackupVaultId = closeBackup?.vaultId ?? null;
  const hurryRunningClose = lifecycle.hurryRunningClose;
  const lifecycleCloseBackupShown = lifecycleCloseBackup !== null;
  const importCloseBackupShown = importCloseBackup !== null;
  const { stopBackup: stopImportCloseBackup } = importInto;
  const handleCloseBackupStop = useCallback(() => {
    if (lifecycleCloseBackupShown && closeBackupVaultId !== null) {
      hurryRunningClose(closeBackupVaultId, true);
    } else if (importCloseBackupShown) {
      stopImportCloseBackup();
    }
  }, [
    closeBackupVaultId,
    hurryRunningClose,
    importCloseBackupShown,
    lifecycleCloseBackupShown,
    stopImportCloseBackup,
  ]);
  const closeBackupSeenRef = useRef<string | null>(null);
  // A close's backup that ended put a zip in place: the open Backups window lists it.
  useEffect(() => {
    if (closeBackupSeenRef.current !== null && closeBackupVaultId === null) {
      setBackupListRefresh((token) => token + 1);
    }
    closeBackupSeenRef.current = closeBackupVaultId;
  }, [closeBackupVaultId]);
  useReloadAfterCopies(
    vaultExport.job !== null ||
      backupJob.job !== null ||
      dataFolderExportJob !== null ||
      closeBackup !== null,
    reloadVaults,
  );
  const handleBackupWriteNow = useCallback(() => {
    const vault = backupsVault;
    if (!vault) return;
    if (!vaultCanSaveBackupNow(vault, pipelineStatus)) return;
    backupJob.start(vault.id);
  }, [backupJob, backupsVault, pipelineStatus]);

  /** Write the export into the folder chosen in its window, named after the vault. */
  const {
    start: startVaultExport,
    stop: handleStopExportVault,
    clearFailure: clearExportFailure,
  } = vaultExport;
  const handleConfirmExportVault = useCallback(
    (request: VaultExportRequest, destDir: string) => {
      if (exportVault) startVaultExport(exportVault, request, destDir);
    },
    [exportVault, startVaultExport],
  );

  const handleRowExport = useCallback(
    (vault: VaultListItem) => {
      const listStatus = resolveVaultListStatus(vault, pipelineStatus);
      if (!vaultService.canExportVault) return;
      if (dataFolderExportJob) {
        show(t("error.data_folder_exporting"));
        return;
      }
      if (exportJob && exportJob.vaultId !== vault.id) {
        show(t("vault.export.busy"));
        return;
      }
      setExportFileLeft(false);
      if (exportJob?.vaultId === vault.id) {
        const current = vaults.find((item) => item.id === vault.id) ?? vault;
        setExportVault(current);
        return;
      }
      if (isVaultPipelineDisplayBusy(listStatus)) {
        show(t("vault.export.blocked_opening"));
        return;
      }
      if (!vaultCanExport(vault, pipelineStatus)) {
        show(t("vault.export.blocked_unlocked"));
        return;
      }
      clearExportFailure();
      setExportVault(vault);
    },
    [
      clearExportFailure,
      dataFolderExportJob,
      exportJob,
      pipelineStatus,
      setExportVault,
      show,
      t,
      vaultService.canExportVault,
      vaults,
    ],
  );

  const isVaultPipelineBusy = lifecycle.isVaultPipelineBusy;

  const rowDensity = VAULT_ROW_DENSITY[viewMode === "blocks" ? "default" : viewMode];
  const rowPaddingY = rowDensity.paddingY;
  const rowPaddingX = rowDensity.paddingX;
  const listPanelWidth = Math.min(windowWidth, MAX_WIDTH_VAULT_LIST);
  const blockColumns = viewMode === "blocks" ? vaultBlocksColumnCount(listPanelWidth) : 1;
  const listData = viewMode === "blocks" ? packRowsForBlocks(displayRows, blockColumns) : flatRows;
  const blockCellWidth =
    blockColumns > 1
      ? (listPanelWidth - PAGE_PAD_H * 2 - spacing.sm * (blockColumns - 1)) / blockColumns
      : undefined;

  const applyListedGroups = (listed: VaultGroup[]) => {
    const merged = mergePendingCreatingGroups(listed, pendingCreateGroupsRef.current.values());
    setGroups(merged);
    const hideIds = new Set(vaultIdsInHiddenGroups(merged));
    const showIds = new Set(vaultIdsUnhiddenByGroups(groupsRef.current, merged));
    if (hideIds.size > 0 || showIds.size > 0) {
      setVaults((current) =>
        current.map((vault) => {
          if (hideIds.has(vault.id)) {
            return vault.hidden ? vault : { ...vault, hidden: true };
          }
          if (showIds.has(vault.id)) {
            return vault.hidden ? { ...vault, hidden: false } : vault;
          }
          return vault;
        }),
      );
    }
  };

  const applyListedIfCurrent = async (generation: number) => {
    if (generation !== groupChangeGenRef.current) return;
    const listed = await vaultGroupService.list();
    if (generation !== groupChangeGenRef.current) return;
    applyListedGroups(listed);
  };

  const showGroupErr = (error: unknown) => {
    if (shouldBumpDataFolderEpoch(error)) {
      void reportDataFolderIntegrityFailure(error);
      return;
    }
    show(t(mobileErrorI18nKey(error)));
  };

  /** A failure always throws; `notify: false` leaves its toast to the caller. */
  const runGroupChange = async (
    work: (generation: number) => Promise<void>,
    options?: { notify?: boolean },
  ) => {
    const generation = ++groupChangeGenRef.current;
    try {
      await work(generation);
    } catch (error) {
      if (generation === groupChangeGenRef.current) {
        if (options?.notify !== false) showGroupErr(error);
        await reload().catch(() => undefined);
      }
      throw error;
    }
  };

  /** A group window stopped waiting: the list its call reads late is not applied. */
  const dropLateGroupList = () => {
    groupChangeGenRef.current += 1;
  };

  const handleSaveGroup = (groupId: string, groupSettings: GroupSettings) =>
    runGroupChange(
      async (generation) => {
        await vaultGroupService.update({ id: groupId, ...groupSettings });
        await applyListedIfCurrent(generation);
      },
      { notify: false },
    );

  const handleDeleteGroup = (groupId: string) =>
    runGroupChange(
      async (generation) => {
        await vaultGroupService.delete(groupId);
        await applyListedIfCurrent(generation);
      },
      { notify: false },
    );

  const persistRootOrders = (nextGroups: VaultGroup[], previous: VaultGroup[]) => {
    const orders = nextGroups
      .filter((group) => previous.find((g) => g.id === group.id)?.order !== group.order)
      .map((group) => ({ id: group.id, order: group.order }));
    if (orders.length === 0) return;
    void runGroupChange(async (generation) => {
      await vaultGroupService.reorder(orders);
      await applyListedIfCurrent(generation);
    }).catch(() => undefined);
  };

  const persistDataFolderOrders = (nextVaults: VaultListItem[], previous: VaultListItem[]) => {
    const orders = nextVaults
      .filter(
        (vault) =>
          previous.find((item) => item.id === vault.id)?.order !== vault.order &&
          !vaultRowControls(vault, pipelineStatus).dragBlocked,
      )
      .map((vault) => ({ id: vault.id, order: vault.order ?? 0 }));
    if (orders.length === 0 || !vaultService.canPersistSettings) return;
    const generation = ++vaultOrderGenRef.current;
    void (async () => {
      try {
        for (const { id, order } of orders) {
          if (vaultOrderGenRef.current !== generation) return;
          const settingsForVault = await vaultService.getSettings(id);
          if (!settingsForVault || settingsForVault.vault.order === order) continue;
          await vaultService.registerSettings(id, {
            ...settingsForVault,
            vault: { ...settingsForVault.vault, order },
          });
        }
      } catch (error) {
        if (vaultOrderGenRef.current !== generation) return;
        if (shouldBumpDataFolderEpoch(error)) {
          void reportDataFolderIntegrityFailure(error);
          return;
        }
        show(t(mobileErrorI18nKey(error)));
      }
    })();
  };

  const applyVaultGroupMembership = async (
    vaultId: string,
    groupId: string | null,
    beforeGroupedVaultId: string | null | undefined,
    generation: number,
  ) => {
    const currentGroups = groupsRef.current;
    const currentGroup = currentGroups.find((g) => g.vaults.includes(vaultId)) ?? null;
    if ((currentGroup?.id ?? null) === groupId && !beforeGroupedVaultId) return;
    if (groupId) {
      const target = currentGroups.find((g) => g.id === groupId);
      if (!target) {
        throw new RpcError(VAULT_ERROR_CODES.GROUP_NOT_FOUND, `group not found: ${groupId}`);
      }
      const nextGroups = assignVaultToGroup(currentGroups, vaultId, groupId, beforeGroupedVaultId, {
        insertAfter: groupedVaultDropInsertsAfter(target),
      });
      const updated = nextGroups.find((g) => g.id === groupId);
      if (!updated) return;
      // Desktop parity — paint membership before the RPC so the group does not flicker.
      setGroups(nextGroups);
      await vaultGroupService.update({ id: groupId, vaults: updated.vaults });
    } else if (currentGroup) {
      const nextGrouped = currentGroup.vaults.filter((id) => id !== vaultId);
      setGroups(
        currentGroups.map((group) =>
          group.id === currentGroup.id ? { ...group, vaults: nextGrouped } : group,
        ),
      );
      await vaultGroupService.update({ id: currentGroup.id, vaults: nextGrouped });
    }
    if (generation !== groupChangeGenRef.current) return;
    await applyListedIfCurrent(generation);
  };

  const assignVaultToGroupByDrag = async (
    vaultId: string,
    groupId: string | null,
    beforeGroupedVaultId?: string | null,
  ) => {
    const currentGroup = groupsRef.current.find((g) => g.vaults.includes(vaultId)) ?? null;
    if ((currentGroup?.id ?? null) === groupId && !beforeGroupedVaultId) {
      return;
    }
    await runGroupChange(async (generation) => {
      await applyVaultGroupMembership(vaultId, groupId, beforeGroupedVaultId, generation);
    });
  };

  const ungroupVaultFromGroup = async (vaultId: string, beforeRootVaultId?: string | null) => {
    const currentGroups = groupsRef.current;
    const source = currentGroups.find((g) => g.vaults.includes(vaultId));
    if (!source) return;

    await runGroupChange(async (generation) => {
      const nextGroups = removeVaultFromGroups(currentGroups, vaultId);
      setGroups(nextGroups);
      await vaultGroupService.update({
        id: source.id,
        vaults: source.vaults.filter((id) => id !== vaultId),
      });
      if (generation !== groupChangeGenRef.current) return;

      if (canReorder) {
        const vault = vaultsRef.current.find((item) => item.id === vaultId);
        if (vault) {
          const previous = currentGroups;
          const hiddenTail = hiddenUngroupedRootVaults(
            vaultsRef.current,
            currentGroups,
            displayRowsRef.current,
          );
          const hiddenGroups = hiddenOmittedRootGroups(currentGroups, displayRowsRef.current);
          const nextRows = insertUngroupedVaultAtRoot(
            displayRowsRef.current,
            vault,
            beforeRootVaultId,
            sortDirection,
            hiddenTail,
            hiddenGroups,
          );
          const previousVaults = vaultsRef.current;
          const nextVaults = previousVaults.map((item) => {
            const row = nextRows.find((r) => r.kind === "vault" && r.vault.id === item.id);
            return row && row.kind === "vault" ? { ...item, order: row.vault.order } : item;
          });
          const nextGroupsWithOrder = removeVaultFromGroups(currentGroups, vaultId).map((group) => {
            const row = nextRows.find((r) => r.kind === "group" && r.group.id === group.id);
            return row && row.kind === "group" ? { ...group, order: row.group.order } : group;
          });
          setVaults(nextVaults);
          setGroups(nextGroupsWithOrder);
          persistDataFolderOrders(nextVaults, previousVaults);
          const orders = nextGroupsWithOrder
            .filter((group) => previous.find((g) => g.id === group.id)?.order !== group.order)
            .map((group) => ({ id: group.id, order: group.order }));
          if (orders.length > 0) {
            await vaultGroupService.reorder(orders);
            if (generation !== groupChangeGenRef.current) return;
          }
        }
      }

      await applyListedIfCurrent(generation);
    });
  };

  const handleCreateGroup = (group: NewGroup) =>
    runGroupChange(
      async (generation) => {
        const id = displayNameToGroupId(
          group.displayName,
          groupsRef.current.map((g) => g.id),
        );
        await vaultGroupService.create({ id, ...group });
        await applyListedIfCurrent(generation);
      },
      { notify: false },
    );

  const handleCommitGroupAssignment = async (
    vaultId: string,
    assignment: CreateVaultGroupAssignment,
  ) => {
    if (assignment.kind === "create") {
      await runGroupChange(
        async (generation) => {
          const pendingEffect = pendingCreateGroupsRef.current.get(vaultId);
          const existingIds = groupsRef.current
            .map((g) => g.id)
            .filter((id) => pendingEffect?.kind !== "create" || id !== pendingEffect.group.id);
          const id =
            pendingCreateGroupId(pendingEffect, assignment, existingIds) ??
            displayNameToGroupId(assignment.displayName, existingIds);
          await vaultGroupService.create({
            id,
            displayName: assignment.displayName,
            vaults: [vaultId],
          });
          pendingCreateGroupsRef.current.delete(vaultId);
          await applyListedIfCurrent(generation);
        },
        { notify: false },
      );
      return;
    }
    await runGroupChange(
      async (generation) => {
        await applyVaultGroupMembership(
          vaultId,
          assignment.kind === "existing" ? assignment.groupId : null,
          undefined,
          generation,
        );
        pendingCreateGroupsRef.current.delete(vaultId);
      },
      { notify: false },
    );
  };

  /** The vault's folder is gone: drop its row, its place in a group, and its windows. */
  function forgetDeletedVault(vaultId: string) {
    void reloadSettings().catch((error: unknown) =>
      show(t(mobileErrorI18nKey(error, "toast.refresh_failed"))),
    );
    groupChangeGenRef.current += 1;
    lifecycleService.clearPasswordInSession(vaultId);
    sessionWritesRef.current.delete(vaultId);
    pendingCreatesRef.current.delete(vaultId);
    setVaults((current) => current.filter((vault) => vault.id !== vaultId));
    setGroups((current) =>
      current.map((group) => ({ ...group, vaults: group.vaults.filter((id) => id !== vaultId) })),
    );
    if (modals.settingsVault?.id === vaultId) {
      setSettingsVault(null);
      setSettingsArea(null);
    }
    setBackupsVault((current) => (current?.id === vaultId ? null : current));
    setResetWorkspaceVaultId((current) => (current === vaultId ? null : current));
    setDeleteVaultId((current) => (current === vaultId ? null : current));
    modals.setVaultInfoVaultId((current) => (current === vaultId ? null : current));
    purgeForVaultClose(vaultId);
    if (lifecycleRequest?.vaultId === vaultId) {
      setLifecycleRequest(null);
    }
  }

  /**
   * Put a delete of `vaultId` in the queue, or Continue one that did not
   * finish, which keeps the mode and the outside-backups choice it began
   * with. `now` removes the files with no overwrite. False when it cannot
   * join; the reason is a toast.
   */
  const enqueueVaultDelete = (
    vaultId: string,
    request: VaultDeleteRequest,
    now: boolean,
  ): boolean => {
    const target = vaults.find((vault) => vault.id === vaultId);
    if (!target) return false;
    if (!vaultService.canDeleteVault) {
      show(t("error.not_implemented"));
      return false;
    }
    if (!isVaultDeleteUnfinished(target, pipelineStatus)) {
      if (isVaultPipelineBusy(vaultId)) {
        show(t("toast.pipeline_busy"));
        return false;
      }
      // A vault whose own delete or backups' delete is in the queue reads `busy`.
      const hold = vaultDeleteHold(target, pipelineStatus);
      if (hold) {
        show(t(VAULT_DELETE_HOLD_I18N_KEY[hold]));
        return false;
      }
      lifecycle.cancelClosingHold(vaultId);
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
    if (queued && behind) show(t("toast.delete_queued", { name: target.displayName }));
    return queued;
  };

  /**
   * Put a delete of backups of `vault` in the queue. A delete waiting behind
   * another shows in the Backups window's footer, which says so.
   */
  const enqueueBackupDelete = (
    vault: VaultListItem,
    keys: readonly string[],
    mode: DeleteMode,
    now: boolean,
  ): boolean => {
    if (!vaultEditAllowed("action.delete_backups", vault, pipelineStatus)) return false;
    return enqueueDelete({
      kind: "backups",
      vaultId: vault.id,
      displayName: vault.displayName,
      keys: [...keys],
      mode,
      now,
    });
  };

  /** The row's Continue for a delete of the vault that did not finish, or its Delete now ask. */
  const handleDeleteWork = (vault: VaultListItem, now: boolean) => {
    if (now) {
      setDeleteNowAsk(vault.id);
      return;
    }
    enqueueVaultDelete(
      vault.id,
      { mode: vault.deleteMode ?? DEFAULT_DELETE_MODE, outsideBackups: false },
      false,
    );
  };

  /**
   * End a running vault delete early or continue an unfinished one without overwriting.
   */
  const confirmDeleteNow = () => {
    const ask = deleteNowAsk;
    setDeleteNowAsk(null);
    if (!ask) return;
    if (runningDelete?.kind === "vault" && runningDelete.vaultId === ask) {
      deleteNowRunning();
      return;
    }
    const vault = vaults.find((one) => one.id === ask);
    if (vault && isVaultDeleteUnfinished(vault, pipelineStatus)) {
      enqueueVaultDelete(
        vault.id,
        { mode: vault.deleteMode ?? DEFAULT_DELETE_MODE, outsideBackups: false },
        true,
      );
    }
  };

  const vaultsRef = useRef(vaults);
  vaultsRef.current = vaults;

  const handleVaultSettingsSaved = useCallback(
    (vaultId: string, patch: Parameters<typeof applyVaultSettingsListPatch>[1]) => {
      const previous = vaults.find((vault) => vault.id === vaultId);
      const nextId = patch.id || vaultId;
      setVaults((prev) =>
        prev.map((vault) =>
          vault.id === vaultId ? applyVaultSettingsListPatch(vault, patch) : vault,
        ),
      );
      if (nextId !== vaultId) {
        setGroups((prev) => remapVaultIdInGroups(prev, vaultId, nextId));
        const writtenAt = sessionWritesRef.current.get(vaultId);
        if (writtenAt !== undefined) {
          sessionWritesRef.current.delete(vaultId);
          sessionWritesRef.current.set(nextId, writtenAt);
        }
        if (settings.ui.last_opened_vault.trim() === vaultId) {
          void patchSettings({ ui: { last_opened_vault: nextId } }, { memoryOnly: true });
        }
      }
      setSettingsVault((current) =>
        current && current.id === vaultId ? applyVaultSettingsListPatch(current, patch) : current,
      );
      if (shouldRecordVaultHidden(previous?.hidden, patch.hidden)) {
        void logService.recordVaultHidden().catch(() => {
          /* Logging must never block hide. */
        });
      }
    },
    [
      logService,
      patchSettings,
      setGroups,
      setSettingsVault,
      setVaults,
      settings.ui.last_opened_vault,
      vaults,
    ],
  );

  const handleKdfSaved = useCallback(
    (vaultId: string, kdf: KdfCost) => {
      setVaults((prev) =>
        prev.map((vault) => (vault.id === vaultId ? applyVaultKdfCost(vault, kdf) : vault)),
      );
    },
    [setVaults],
  );

  const handlePersistBusyChange = useCallback((vaultIds: readonly string[] | null) => {
    settingsPersistVaultIdsRef.current = new Set(vaultIds ?? []);
  }, []);

  /**
   * The vault a create listed was not made: what it picked is let go, and its
   * row and the group it would join go.
   */
  const dropCreatePlaceholder = (vaultId: string) => {
    releaseClaimedImport(vaultId);
    const pendingEffect = pendingCreateGroupsRef.current.get(vaultId);
    pendingCreatesRef.current.delete(vaultId);
    pendingCreateGroupsRef.current.delete(vaultId);
    sessionWritesRef.current.delete(vaultId);
    setVaults((current) => current.filter((vault) => vault.id !== vaultId));
    if (pendingEffect) {
      setGroups((current) => rollbackPendingCreateGroupEffect(current, pendingEffect));
    }
  };

  /** Run the create of a vault whose row is listed. */
  const runCreate = ({ result, passwords, answers }: AskedCreate) => {
    const welcome = buildVaultWelcomeFiles(result, { t, dateFormat });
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
          releaseClaimedImport(result.vaultId);
          void reloadSettings().catch((error: unknown) =>
            show(t(mobileErrorI18nKey(error, "toast.refresh_failed"))),
          );
          const leftOut = leftOutReport(result.displayName, ending);
          if (leftOut) setLeftOutImports((waiting) => [...waiting, leftOut]);
          if (ending.removed) {
            dropCreatePlaceholder(result.vaultId);
            reloadVaults();
            return;
          }
          sessionWritesRef.current.set(result.vaultId, Date.now());
          if (shouldRecordVaultHidden(false, result.settings.vault.hidden)) {
            void logService.recordVaultHidden().catch(() => {
              /* Logging must never block hide. */
            });
          }
          void (async () => {
            const assignment = result.groupAssignment;
            if (assignment.kind !== "none") {
              try {
                await handleCommitGroupAssignment(result.vaultId, assignment);
              } catch (error) {
                show(t(mobileErrorI18nKey(error, "error.unexpected")));
              }
            }
            const listed = await reload();
            if (listed.some((row) => row.id === result.vaultId)) {
              pendingCreatesRef.current.delete(result.vaultId);
              pendingCreateGroupsRef.current.delete(result.vaultId);
            }
          })();
        },
        // Core keeps the files a failure got in (Import not finished), and a
        // stopped import it could not seal in recovery: its list says.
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
  };

  /** The person answered what a create's import asked: it runs again, or its row goes. */
  const answerAskedImport = (vaultId: string, proceed: boolean) => {
    const asked = askedRetriesRef.current.get(vaultId);
    askedRetriesRef.current.delete(vaultId);
    setAskedImports((waiting) => waiting.filter((item) => item.vaultId !== vaultId));
    if (proceed && asked) runCreate(asked);
    else dropCreatePlaceholder(vaultId);
  };

  const handleCreateVault = (result: CreateVaultResult, passwords: CreateVaultPasswords) => {
    // Another vault being created only queues this one. The same id still in
    // flight is taken.
    if (
      vaults.some((vault) => vault.id === result.vaultId) ||
      isVaultPipelineBusy(result.vaultId)
    ) {
      throw new RpcError(
        VAULT_ERROR_CODES.VAULT_ALREADY_EXISTS,
        `vault already exists: ${result.vaultId}`,
      );
    }

    const placeholder = buildCreatingVaultListItem(result);
    pendingCreatesRef.current.set(result.vaultId, placeholder);
    sessionWritesRef.current.set(result.vaultId, Date.now());
    setVaults((current) => sortVaultsByOrder([...current, placeholder]));

    const groupEffect = buildPendingCreateGroupEffect(
      result.groupAssignment,
      result.vaultId,
      groupsRef.current,
    );
    if (groupEffect) {
      pendingCreateGroupsRef.current.set(result.vaultId, groupEffect);
      setGroups((current) => applyPendingCreateGroupEffect(current, groupEffect));
    }
    // The window lets go of what it chose when it closes, and this create may wait behind another.
    if (result.importFilePath) claimPendingImport(result.vaultId, result.importFilePath);
    runCreate({ result, passwords, answers: {} });
  };

  return {
    overwrite,
    t,
    settings,
    patchSettings,
    show,
    dismiss,
    toast,
    groupsUnavailable,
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
        if (leaveOut && !leaveOut()) {
          show(t("toast.import_into_busy"));
          importIntoSource.clear();
        }
      },
      onClose: () => {
        if (askedImport) {
          answerAskedImport(askedImport.vaultId, false);
          return;
        }
        if (refusedImportInto) {
          importIntoLeaveOutRef.current = null;
          setRefusedImportInto(null);
          importIntoSource.clear();
          return;
        }
        setLeftOutImports((waiting) => waiting.slice(1));
      },
    },
    exportWindow: {
      failure: windowFailure(vaultExport.failure, exportVault?.id ?? null, (error) => ({
        key: mobileErrorI18nKey(error, "vault.export.failed"),
        message: mobileErrorText(error, t, "vault.export.failed"),
      })),
      onClearFailure: clearExportFailure,
      fileLeft: exportFileLeft,
    },
    importIntoWindow: {
      vault: vaults.find((vault) => vault.id === importIntoVaultId) ?? null,
      asideForQuestion: importBlockedReport !== null,
      job: importIntoJob,
      failure: windowFailure(importInto.failure, importIntoVaultId, (error) => ({
        key: mobileErrorI18nKey(error, "error.unexpected"),
        message: importIntoErrorText(error),
      })),
      onClearFailure: importInto.clearFailure,
      onClose: () => setImportIntoVaultId(null),
      onImport: startImportInto,
      onStop: importInto.stop,
    },
    openImportInto: (vault: VaultListItem) => {
      importInto.clearFailure();
      setImportIntoVaultId(vault.id);
    },
    openFromVault,
    setMeasuredHeaderHeight,
    ...state,
    ...modals,
    insets,
    appHeaderHeight,
    groupsRef,
    sortMode,
    sortDirection,
    viewMode,
    searchActive,
    vaultListShowDrag,
    showHeaderMore,
    showGroupSettings,
    vaultListAllowDragIntoGroup,
    canReorder,
    takenNames,
    lettersLost,
    existingOrders,
    vaultInfoVault,
    backupsVault,
    backupWriteJob,
    backupCloseBackup,
    backupChangeBackup,
    backupListRefresh,
    handleBackupWriteNow,
    backupExportFolder,
    backupExportJob: backupExport.job,
    handleBackupExport,
    handleBackupExportBusy,
    handleBackupExportStop: backupExport.stop,
    backupMoveJob: backupMove.job,
    handleBackupMove,
    handleBackupMoveStop: backupMove.stop,
    stopBackupsFollow: backupsFollow.stop,
    dataFolderExportControls,
    displayRowsRef,
    searchNoMatches,
    visibleVaults,
    lifecycle,
    refresh,
    forgetPlainRecord,
    openCreate,
    closeCreate,
    pipelineStatus,
    stopRowWork,
    rebuildFromUnlock,
    passwordJob,
    kdfJob,
    storageJob,
    vaultSettings: {
      vault: settingsVault,
      area: modals.settingsArea,
      groups,
      takenNames,
      onSaved: handleVaultSettingsSaved,
      onRenamed: backupsFollow.follow,
      onPersistBusyChange: handlePersistBusyChange,
      onCommitGroupAssignment: handleCommitGroupAssignment,
      passwordChange: {
        job: passwordJob,
        outcome: passwordOutcome,
        change: passwordChange.changePassword,
        finish: passwordChange.finish,
        stop: passwordChange.stop,
      },
      kdfChange: {
        job: kdfJob,
        outcome: kdfOutcome,
        change: kdfChange.changeKdf,
        stop: kdfChange.stop,
      },
      storageChange: {
        job: storageJob,
        outcome: storageOutcome,
        change: storageChange.changeStorage,
        stop: storageChange.stop,
      },
      onNotice: show,
      onClose: () => {
        setSettingsVault(null);
        setSettingsArea(null);
      },
    },
    groupsModal: {
      open: modals.groupsOpen,
      onClose: () => modals.setGroupsOpen(false),
      onCreate: handleCreateGroup,
      onNotice: show,
      onTimeout: dropLateGroupList,
      onDirtyChange: modals.setGroupsDirty,
      vaults: visibleVaults,
      groups,
      includeHidden: showHidden,
    },
    groupSettings: {
      groupId: settingsGroup?.id ?? null,
      group: settingsGroup,
      onClose: () => setSettingsGroup(null),
      onSave: handleSaveGroup,
      onNotice: show,
      onTimeout: dropLateGroupList,
      vaults: visibleVaults,
      groups,
      includeHidden: showHidden,
    },
    groupDelete: {
      group: deleteGroup,
      onClose: () => setDeleteGroup(null),
      onDelete: handleDeleteGroup,
      onNotice: show,
      onTimeout: dropLateGroupList,
    },
    canDeleteDataFolder,
    resetWorkspaceVault: vaults.find((vault) => vault.id === resetWorkspaceVaultId) ?? null,
    deleteVault,
    deleteQueue: deletes,
    enqueueVaultDelete,
    cancelDelete,
    handleDeleteWork,
    deleteNow: {
      open: deleteNowAsk !== null,
      subject: "vault" as const,
      contextTitle: vaults.find((vault) => vault.id === deleteNowAsk)?.displayName,
      onCancel: () => setDeleteNowAsk(null),
      onConfirm: confirmDeleteNow,
    },
    backupDeleteAllowed:
      backupsVault !== null &&
      vaultEditAllowed("action.delete_backups", backupsVault, pipelineStatus),
    deleteBackups: (keys: readonly string[], mode: DeleteMode, now: boolean) =>
      backupsVault !== null && enqueueBackupDelete(backupsVault, keys, mode, now),
    deleteNowRunning,
    backupWriteStop: backupWriteJob?.queued
      ? () => backupJob.cancel(backupWriteJob.id)
      : backupJob.stop,
    handleCloseBackupStop,
    handleChangeBackupStop: passwordChange.skipBackup,
    handleConfirmExportVault,
    handleStopExportVault,
    handleRowExport,
    exportFolders,
    exportRun,
    rowDensity,
    rowPaddingY,
    rowPaddingX,
    blockColumns,
    listData,
    blockCellWidth,
    applyListedIfCurrent,
    runGroupChange,
    persistRootOrders,
    persistDataFolderOrders,
    assignVaultToGroupByDrag,
    ungroupVaultFromGroup,
    vaultsRef,
    handleCreateVault,
    vaultGroupService,
  };
}
