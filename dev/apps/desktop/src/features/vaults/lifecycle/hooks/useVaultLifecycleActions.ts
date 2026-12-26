import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import {
  appConfigEditAllowed,
  canRunIdleAutoClose,
  errorOnPasswordField,
  idleWarningText,
  insufficientRamText,
  sizedErrorMessage,
  type AutoCloseWhenBusy,
  type ErrorMessage,
  type IdleAutoCloseWarning,
  type IdleLockResult,
  isRpcError,
  isVaultSessionGone,
  isVaultCredentialChallengeI18nKey,
  isVaultPipelineDisplayBusy,
  offersVaultRebuild,
  vaultExportToast,
  vaultRowJobWork,
  type VaultRowWork,
  createdVaultText,
  createdVaultToastMs,
  pipelineCompleteText,
  plainPlaceChanges,
  storageModeIsPlaintext,
  storageResetToastKey,
  importSpaceShortText,
  BACKUP_CLOSE_TOAST_MS,
  backupCloseFailureToastKey,
  closeBackupReasonToastKey,
  persistenceSkippedToastKey,
  switchMessage,
  switchesMessage,
  ENDED_SESSIONS_TOAST_MS,
  endedSessionsText,
  shouldBumpDataFolderEpoch,
  type AttachAnswer,
  type AttachDecision,
  type BackupFailureReason,
  type CloseVaultOutcome,
  type CreateEnding,
  type DeviceGroups,
  type FolderSwitch,
  type PlainCloseSummary,
  type PlainLeftover,
  type PlainPlaceChoice,
  type PlainRecoveryAction,
  type VaultExportRequest,
  type VaultLifecycleIntent,
  type VaultClosePrompt,
  type VaultRuntimePatch,
  type VaultUnlockedChoice,
  type VaultOpened,
  vaultCloseBlocker,
  askCloseToHurry,
  closeNowApplies,
  closeNowNeedsConfirm,
  resolveVaultDisplayStatus,
  resolveVaultListStatus,
  touchVaultLastAccessed,
  vaultCanExport,
  isVaultOpenJobPending,
  type VaultListItem,
  scheduleOpenFileManagerIfIdle,
  draftSaveErrorText,
  withFolderConfirm,
  withoutFolderConfirm,
  type FolderConfirm,
  saveDirtyVaultDrafts,
  type DraftSaver,
  JOB_ERROR_CODES,
  NO_APP_LIST_CHANGES,
  NO_VAULT_LIST_CHANGES,
  newJobId,
} from "@upriv/shared";
import {
  TOAST_DEFAULT_MS,
  hereDevice,
  useBlobsUpdateAfterOpen,
  useClosingDisplayHold,
  useDeviceInfo,
  useEndedSessions,
  usePlainLeftoverRemoveJob,
  useVaultExportJob,
  useVaultPipelineRun,
} from "@upriv/shared/react";
import { desktopErrorI18nKey } from "@/lib/errorMessages";
import { leaveFullscreen } from "@/lib/fullscreen";
import {
  useDeviceService,
  useJobService,
  useVaultFileSystemService,
  useVaultLifecycleService,
  useVaultSecurityService,
  useVaultService,
} from "@/platform/services";
import { useAppSettingsContext } from "@/features/system/settings";
import type { VaultListLifecycleModals } from "@/features/vaults/list";
import {
  fileManagerDismissIntent,
  hasUnsavedWorkspaceChanges,
  useFileManager,
} from "@/features/vaults/file-manager";
import type { I18nKey, I18nParams } from "@/i18n/types";
import {
  rpcFuseInstall,
  rpcVaultConfigGet,
  rpcVaultConfigSave,
  rpcVaultPlainDeletions,
  rpcVaultUnlockedDestination,
  rpcVaultPlainHeld,
  rpcVaultPlainLeftover,
  rpcVaultPlainLeftoverRemove,
  rpcWinFspInstall,
} from "@/lib/rpc";
import { useAttachWhenFoldersTurnOn } from "./useAttachWhenFoldersTurnOn";
import { useVaultAutoClose } from "./useVaultAutoClose";

interface UseVaultLifecycleActionsOptions {
  vaults: VaultListItem[];
  setVaultRuntimeState: (vaultId: string, patch: VaultRuntimePatch) => void;
  modals: VaultListLifecycleModals;
  showToast: (message: string, durationMs?: number) => void;
  showError: (error: unknown, fallback: I18nKey) => void;
  dismissToast: () => void;
  t: (key: I18nKey, params?: I18nParams) => string;
  /** Vault ids whose settings persist is in flight — Open/Unlock must wait. */
  settingsPersistVaultIdsRef?: MutableRefObject<Set<string>>;
  /** Closed-vault work (password / Unlock effort) that must refuse open. */
  blockOpenVaultIdsRef?: MutableRefObject<Set<string>>;
  /** An open reset the vault's storage value: its row reads encrypted. */
  onStorageReset?: (vaultId: string) => void;
  /**
   * A close answered whether zips of the vault are recorded outside the data
   * folder: the row follows, so Delete vault's switch is right with no reload.
   */
  onOutsideBackups: (vaultId: string, outsideBackups: boolean) => void;
  /** Core ended sessions with nothing more saved: the rows are read again. */
  onSessionsEnded: () => void;
}

export function useVaultLifecycleActions({
  vaults,
  setVaultRuntimeState,
  modals,
  showToast,
  showError,
  dismissToast,
  t,
  settingsPersistVaultIdsRef,
  blockOpenVaultIdsRef,
  onStorageReset,
  onOutsideBackups,
  onSessionsEnded,
}: UseVaultLifecycleActionsOptions) {
  const vaultService = useVaultService();
  const fs = useVaultFileSystemService();
  const lifecycleService = useVaultLifecycleService();
  const jobs = useJobService();
  const updateBlobs = useBlobsUpdateAfterOpen(useVaultSecurityService());
  const {
    settings,
    settingsOnDisk,
    patchSettings,
    replaceSettings,
    getSettingsSnapshot,
    reportDataFolderIntegrityFailure,
  } = useAppSettingsContext();
  const here = hereDevice(useDeviceInfo(useDeviceService()));
  const {
    purgeForVaultClose,
    flushWorkspaceSnapshot,
    getEntry,
    subscribe: subscribeFileManager,
    dismiss: dismissFileManager,
    cancelImports: cancelFileManagerImports,
    dispatchWorkspace,
    openFromVault,
  } = useFileManager();
  const pipeline = useVaultPipelineRun({
    errorToI18nKey: desktopErrorI18nKey,
    jobs,
    onStopRefused: (error) => showError(error, "error.job_not_stoppable"),
  });
  const closingHold = useClosingDisplayHold();
  const pipelineBackgroundRef = useRef(false);
  const vaultsRef = useRef(vaults);
  vaultsRef.current = vaults;
  const reportIdleCloseFailureRef = useRef<(vaultId: string) => void>(() => {});
  /** Vaults told "closes after the import"; an import that ends lets the next one tell again. */
  const importCloseNoticeRef = useRef(new Set<string>());
  const idleNoticeAtRef = useRef(0);
  useEffect(
    () =>
      subscribeFileManager(() => {
        for (const id of importCloseNoticeRef.current) {
          if (!getEntry(id)?.importInFlight) importCloseNoticeRef.current.delete(id);
        }
      }),
    [getEntry, subscribeFileManager],
  );
  const closeStartedWhileOpenRef = useRef(new Map<string, boolean>());
  const [credentialBusy, setCredentialBusy] = useState(false);
  /** Why the unlock window's last try failed; a lack of RAM names its sizes. */
  const [credentialError, setCredentialError] = useState<ErrorMessage | null>(null);
  const credentialVerifyIdsRef = useRef(new Set<string>());
  /**
   * The password typed for each unlock still running, shown again in its
   * field if the window reopens; every outcome drops it.
   */
  const unlockRetainPasswordsRef = useRef(new Map<string, string>());
  /** Drops a stale close-all loop when the user starts another. */
  const closeAllGenRef = useRef(0);
  /** A Close all reports the backups that went to another folder in one toast. */
  const closeAllBackupsRef = useRef<{ waiting: Set<string>; switches: FolderSwitch[] } | null>(
    null,
  );
  const backupSwitchedRef = useRef<FolderSwitch | null>(null);
  /** What an open did beyond the unlock (another folder, a storage reset), shown once it lands. */
  const openedRef = useRef(new Map<string, VaultOpened>());
  /** The attach running for each vault, by job id. */
  const attachJobsRef = useRef(new Map<string, string>());
  /** An encrypted vault whose unlocked folder needs a driver that is not installed. */
  const [driverPrompt, setDriverPrompt] = useState<{ vaultId: string } | null>(null);
  const [driverInstalling, setDriverInstalling] = useState(false);
  /** An open vault whose unlocked folder is not yet sealed inside its encrypted index. */
  const [folderConfirms, setFolderConfirms] = useState<readonly FolderConfirm[]>([]);
  const folderConfirmPrompt = folderConfirms[0] ?? null;
  const [folderConfirmBusy, setFolderConfirmBusy] = useState(false);
  const [closePrompt, setClosePrompt] = useState<VaultClosePrompt | null>(null);
  const closePromptRef = useRef(closePrompt);
  closePromptRef.current = closePrompt;
  const closePromptSaveGenRef = useRef(0);
  const closePromptSaveInFlightRef = useRef(false);
  const [closePromptSaving, setClosePromptSaving] = useState(false);
  /** Why a prompt's save did not finish; only that prompt's window shows it. */
  const [closePromptFailure, setClosePromptFailure] = useState<{
    prompt: VaultClosePrompt | null;
    text: string;
  } | null>(null);
  /** Closes that wait for their import to land, after Close and cancel. */
  const closeAfterImportRef = useRef(new Set<string>());
  const [closeNowPrompt, setCloseNowPrompt] = useState<{
    vaultId: string;
    unsaved: boolean;
  } | null>(null);
  /** Running or waiting closes told to finish the Close now way. */
  const [backupStop, setBackupStop] = useState<{ id: string; at: number } | null>(null);
  const closeNowAskedRef = useRef(new Set<string>());
  /** When each of those closes was told, so a Stop shows how long it waits. */
  const [closeNowAskedAt, setCloseNowAskedAt] = useState<ReadonlyMap<string, number>>(
    () => new Map(),
  );
  const closeNowVaultIds = useMemo(() => [...closeNowAskedAt.keys()], [closeNowAskedAt]);

  const markCredentialVerify = useCallback((vaultId: string) => {
    credentialVerifyIdsRef.current.add(vaultId);
  }, []);

  const clearCredentialVerify = useCallback((vaultId: string) => {
    credentialVerifyIdsRef.current.delete(vaultId);
  }, []);

  const isCredentialVerifying = useCallback((vaultId: string) => {
    return credentialVerifyIdsRef.current.has(vaultId);
  }, []);

  const {
    setLifecycleRequest,
    lifecycleRequest,
    lifecycleVault,
    setRecoveryVaultId,
    recoveryVaultId,
    exportVaultId,
    setExportVaultId,
    exportVault,
    setExportPasswordError,
  } = modals;
  /** The vault the Export window shows now, read when an export settles. */
  const exportWindowVaultIdRef = useRef(exportVaultId);
  exportWindowVaultIdRef.current = exportVaultId;
  const vaultExport = useVaultExportJob(vaultService, jobs, {
    onExported: (written, target) => {
      const toast = vaultExportToast(target, written, t);
      showToast(toast.message, toast.durationMs ?? undefined);
      setExportVaultId(null);
    },
    onFailed: (error, target) => {
      const key = desktopErrorI18nKey(error, "vault.export.failed");
      if (!errorOnPasswordField(key)) {
        showError(error, "vault.export.failed");
        return;
      }
      // The window marks its password field; a window already closed gets a toast.
      const message = t(key);
      if (exportWindowVaultIdRef.current === target.vaultId) {
        setExportPasswordError({ vaultId: target.vaultId, message });
      } else {
        showToast(message);
      }
    },
    onCancelled: () => {
      showToast(t("toast.vault_export_cancelled"));
      setExportVaultId(null);
    },
    onStopRefused: (error) => showError(error, "error.job_not_stoppable"),
  });
  const exportJobVaultId = vaultExport.job?.vaultId ?? null;
  const plainLeftoverRemove = usePlainLeftoverRemoveJob(rpcVaultPlainLeftoverRemove, jobs, {
    onRemoved: (vaultId, wipe) => {
      if (wipe.kept > 0) {
        showToast(t("toast.recovery_incomplete"));
        return;
      }
      purgeForVaultClose(vaultId);
      lifecycleService.clearPasswordInSession(vaultId);
      setVaultRuntimeState(vaultId, { session: null, autoClosed: false, plainLeftover: false });
      showToast(t("toast.recovery_discarded"));
    },
    onFailed: (error) => showError(error, "error.unexpected"),
    onCancelled: () => showToast(t("toast.recovery_stopped")),
    onStopRefused: (_vaultId, error) => showError(error, "error.job_not_stoppable"),
  });
  const { start: startPlainLeftoverRemove } = plainLeftoverRemove;
  const lifecycleRequestRef = useRef(lifecycleRequest);
  lifecycleRequestRef.current = lifecycleRequest;
  const plainCloseRef = useRef<PlainCloseSummary | null>(null);
  const backupFailureRef = useRef<BackupFailureReason | null>(null);
  /**
   * Why the close backed up files that did not change, where the zip went,
   * what it kept, and whether it left the records as they were.
   */
  const backupReasonRef = useRef<Pick<
    CloseVaultOutcome,
    "backupStopped" | "backupReason" | "backupFolder" | "backupKept" | "persistenceSkipped"
  > | null>(null);
  const [placeVaultId, setPlaceVaultId] = useState<string | null>(null);
  const [placeSubmitting, setPlaceSubmitting] = useState(false);
  /**
   * The vault's own unlocked folders while "Where should the files go?" is
   * open, so a typed folder is checked against them; `null` while they load.
   */
  const [placeVaultUnlocked, setPlaceVaultUnlocked] =
    useState<DeviceGroups<VaultUnlockedChoice> | null>(null);
  useEffect(() => {
    setPlaceVaultUnlocked(null);
    if (!placeVaultId) return;
    let cancelled = false;
    void rpcVaultConfigGet(placeVaultId).then(
      (config) => {
        if (!cancelled) setPlaceVaultUnlocked(config.unlocked_folder.devices);
      },
      () => {
        // Unread, the folder is checked without the vault's rows; Continue
        // reads the settings again and reports what fails.
        if (!cancelled) setPlaceVaultUnlocked({});
      },
    );
    return () => {
      cancelled = true;
    };
  }, [placeVaultId]);
  const [heldPrompt, setHeldPrompt] = useState<{
    vaultId: string;
    count: number;
    paths: string[];
  } | null>(null);
  const [heldSubmitting, setHeldSubmitting] = useState(false);
  const [recoveryLeftover, setRecoveryLeftover] = useState<PlainLeftover | null | undefined>(null);

  useEffect(() => {
    if (!recoveryVaultId) {
      setRecoveryLeftover(null);
      return;
    }
    // A leftover is real plain text on the disk whatever the vault's mode:
    // its record decides, so a vault whose copy says encrypted is offered
    // Delete the folder too.
    const vault = vaultsRef.current.find((item) => item.id === recoveryVaultId);
    if (!vault?.plainLeftover) {
      setRecoveryLeftover(null);
      return;
    }
    let cancelled = false;
    setRecoveryLeftover(undefined);
    void rpcVaultPlainLeftover(recoveryVaultId)
      .then((leftover) => {
        if (!cancelled) setRecoveryLeftover(leftover);
      })
      .catch((error) => {
        if (!cancelled) showError(error, "error.unexpected");
      });
    return () => {
      cancelled = true;
    };
  }, [recoveryVaultId, showError]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      const openPlain = vaultsRef.current.filter(
        (vault) =>
          storageModeIsPlaintext(vault.storageMode) && resolveVaultDisplayStatus(vault) === "open",
      );
      for (const vault of openPlain) {
        void rpcVaultPlainHeld(vault.id)
          .then((status) => {
            if (status.heldCount > 0) {
              setHeldPrompt({
                vaultId: vault.id,
                count: status.heldCount,
                paths: status.heldDeletions,
              });
            }
          })
          .catch(() => undefined);
      }
    }, 20_000);
    return () => window.clearInterval(timer);
  }, []);

  const vaultOpenHeld = useCallback(
    (vaultId: string) =>
      exportJobVaultId === vaultId || (blockOpenVaultIdsRef?.current.has(vaultId) ?? false),
    [blockOpenVaultIdsRef, exportJobVaultId],
  );

  useEffect(() => {
    if (!exportJobVaultId || lifecycleRequest?.vaultId !== exportJobVaultId) return;
    // Close a leftover unlock dialog. The busy toast stays on the open attempt.
    setLifecycleRequest(null);
  }, [exportJobVaultId, lifecycleRequest, setLifecycleRequest]);

  const plainLeftoverRemoveJob = plainLeftoverRemove.job;
  const rowWork = useMemo(() => {
    const work: Record<string, VaultRowWork> = {};
    // Waiting here, not sent yet: Stop drops it from the queue. A close has no Stop.
    for (const waiting of pipeline.queued) {
      if (waiting.kind === "close") continue;
      work[waiting.vaultId] = { startedAt: null, timed: false, stop: "ready", stoppingSince: null };
    }
    const run = pipeline.runWork;
    const runKind = pipeline.run?.kind;
    if (run && runKind === "close") {
      const backup = pipeline.closeBackup;
      work[run.vaultId] = backup
        ? vaultRowJobWork({
            startedAt: backup.startedAt,
            stoppable: backup.progress?.stoppable ?? true,
            stoppingSince:
              backupStop?.id === run.vaultId
                ? backupStop.at
                : (closeNowAskedAt.get(run.vaultId) ?? null),
          })
        : {
            startedAt: run.startedAt,
            timed: true,
            stop: null,
            stoppingSince: null,
          };
    } else if (run) {
      // An encrypted unlock is short by nature; filling a plain-text folder is not.
      const mode = vaults.find((vault) => vault.id === run.vaultId)?.storageMode;
      const timed = runKind !== "open" || (mode !== undefined && storageModeIsPlaintext(mode));
      work[run.vaultId] = vaultRowJobWork({ ...run, timed });
    }
    const exportJob = vaultExport.job;
    if (exportJob) {
      work[exportJob.vaultId] = vaultRowJobWork({
        startedAt: exportJob.startedAt,
        stoppable: exportJob.progress?.stoppable ?? true,
        stoppingSince: exportJob.stoppingSince,
      });
    }
    if (plainLeftoverRemoveJob) {
      work[plainLeftoverRemoveJob.vaultId] = vaultRowJobWork({
        startedAt: plainLeftoverRemoveJob.startedAt,
        stoppable: plainLeftoverRemoveJob.progress?.stoppable ?? true,
        stoppingSince: plainLeftoverRemoveJob.stoppingSince,
      });
    }
    return work;
  }, [
    backupStop,
    closeNowAskedAt,
    pipeline.closeBackup,
    pipeline.queued,
    pipeline.run?.kind,
    pipeline.runWork,
    plainLeftoverRemoveJob,
    vaultExport.job,
    vaults,
  ]);

  const pipelineListStatus = useMemo(
    () => ({
      openingVaultIds: pipeline.openingVaultIds,
      closingVaultIds: [...new Set([...pipeline.closingVaultIds, ...closingHold.holdIds])],
      rotatingVaultIds: pipeline.rotatingVaultIds,
      erasingVaultIds: pipeline.erasingVaultIds,
      backingUpVaultIds: pipeline.backingUpVaultIds,
      exportingVaultIds: exportJobVaultId ? [exportJobVaultId] : [],
      creatingVaultIds: pipeline.creatingVaultIds,
      importingVaultIds: pipeline.importingVaultIds,
      queuedVaultIds: pipeline.queuedVaultIds,
      queuedOpenVaultIds: pipeline.queuedOpenVaultIds,
      recoveringVaultIds: plainLeftoverRemoveJob ? [plainLeftoverRemoveJob.vaultId] : undefined,
      closeNowVaultIds,
      rowWork,
    }),
    [
      closeNowVaultIds,
      closingHold.holdIds,
      exportJobVaultId,
      pipeline.backingUpVaultIds,
      pipeline.closingVaultIds,
      pipeline.creatingVaultIds,
      pipeline.rotatingVaultIds,
      pipeline.erasingVaultIds,
      pipeline.importingVaultIds,
      pipeline.openingVaultIds,
      pipeline.queuedOpenVaultIds,
      pipeline.queuedVaultIds,
      plainLeftoverRemoveJob,
      rowWork,
    ],
  );

  /**
   * Stop the work a row shows: an open or a create (waiting or running), a
   * vault export, or the removal of a leftover folder. Core has the last word:
   * a stop it refuses comes back as a toast.
   */
  const stopVaultWork = useCallback(
    (vaultId: string) => {
      if (pipeline.isVaultPipelineBusy(vaultId)) {
        pipeline.stop(vaultId);
        return;
      }
      if (vaultExport.job?.vaultId === vaultId) {
        vaultExport.stop();
        return;
      }
      if (plainLeftoverRemove.job?.vaultId === vaultId) plainLeftoverRemove.stop();
    },
    [pipeline, plainLeftoverRemove, vaultExport],
  );

  const revertCloseFailure = useCallback(
    (vaultId: string) => {
      closingHold.cancel(vaultId);
      const vault = vaultsRef.current.find((item) => item.id === vaultId);
      if (!vault) return;
      const wasOpen = closeStartedWhileOpenRef.current.get(vaultId) ?? false;
      closeStartedWhileOpenRef.current.delete(vaultId);
      if (wasOpen) {
        setVaultRuntimeState(vaultId, { session: "open", autoClosed: false });
        return;
      }
      setVaultRuntimeState(vaultId, { session: null, autoClosed: false });
    },
    [closingHold, setVaultRuntimeState],
  );

  /** A vault's name for a toast, by id. */
  const vaultName = useCallback(
    (vaultId: string) =>
      vaultsRef.current.find((item) => item.id === vaultId)?.displayName ?? vaultId,
    [],
  );

  const releaseClosedSession = useCallback(
    (vaultId: string) => {
      purgeForVaultClose(vaultId);
      lifecycleService.clearPasswordInSession(vaultId);
      setFolderConfirms((waiting) => withoutFolderConfirm(waiting, vaultId));
    },
    [lifecycleService, purgeForVaultClose],
  );

  /** Core ended these sessions with nothing more saved: the vaults are in recovery. */
  const endSessions = useCallback(
    (vaultIds: readonly string[]) => {
      for (const vaultId of vaultIds) {
        closingHold.cancel(vaultId);
        closeStartedWhileOpenRef.current.delete(vaultId);
        releaseClosedSession(vaultId);
        setVaultRuntimeState(vaultId, { session: "recovery", autoClosed: false });
      }
      onSessionsEnded();
    },
    [closingHold, onSessionsEnded, releaseClosedSession, setVaultRuntimeState],
  );

  const askEndedSessions = useEndedSessions(vaultService, settingsOnDisk, vaults, {
    onEnded: (ended) => {
      endSessions(ended.map((vault) => vault.id));
      showToast(endedSessionsText(ended, t), ENDED_SESSIONS_TOAST_MS);
    },
    onFailed: (error) => {
      if (shouldBumpDataFolderEpoch(error)) void reportDataFolderIntegrityFailure(error);
    },
  });

  const handlePipelineError = useCallback(
    (vaultId: string, kind: "open" | "close", errorI18nKey: I18nKey, error: unknown) => {
      const wasBackground = pipelineBackgroundRef.current;
      pipelineBackgroundRef.current = false;
      if (kind === "close" && isVaultSessionGone(error)) {
        // One toast names every vault that ended with its drive.
        endSessions([vaultId]);
        askEndedSessions();
        if (wasBackground) pipeline.dismissFailure();
        return;
      }

      dismissToast();
      const broken = kind === "close" && errorI18nKey === "error.vault_session_broken";
      showToast(
        broken ? t("toast.vault_session_broken", { name: vaultName(vaultId) }) : t(errorI18nKey),
        8000,
      );

      if (kind === "open") {
        lifecycleService.clearPasswordInSession(vaultId);
      }

      if (broken) endSessions([vaultId]);
      else if (kind === "close") revertCloseFailure(vaultId);

      if (wasBackground) {
        pipeline.dismissFailure();
      }
    },
    [
      askEndedSessions,
      dismissToast,
      endSessions,
      lifecycleService,
      pipeline,
      revertCloseFailure,
      showToast,
      t,
      vaultName,
    ],
  );

  const finishOpenVault = useCallback(
    (vaultId: string) => {
      closingHold.cancel(vaultId);
      // An open that lands kept any import it found cut off.
      setVaultRuntimeState(vaultId, {
        session: "open",
        autoClosed: false,
        importUnfinished: false,
        ...touchVaultLastAccessed(t("vault.last_accessed.just_now")),
      });
      if (settings.app.last_opened_vault !== vaultId) {
        void patchSettings({ app: { last_opened_vault: vaultId } });
      }
    },
    [closingHold, patchSettings, setVaultRuntimeState, settings.app.last_opened_vault, t],
  );

  const revealClosed = useCallback(
    (vaultId: string, autoClosed = false) => {
      closeStartedWhileOpenRef.current.delete(vaultId);
      setVaultRuntimeState(vaultId, { session: null, autoClosed });
    },
    [setVaultRuntimeState],
  );

  /** The toast of an open or a close, shown when it ran in the background. */
  const notifyPipelineComplete = useCallback(
    (vaultId: string, kind: "open" | "close") => {
      dismissToast();
      if (!pipelineBackgroundRef.current) return;

      const vault = vaults.find((item) => item.id === vaultId);
      if (!vault) return;

      showToast(pipelineCompleteText(kind, vault.displayName, t));
      pipelineBackgroundRef.current = false;
    },
    [dismissToast, showToast, t, vaults],
  );

  /**
   * A create's toast. A create runs in the background, so its end is always
   * told: ready, what it left out, or the person's stop with what got in.
   */
  const notifyCreated = useCallback(
    (vaultId: string, ending: CreateEnding) => {
      dismissToast();
      showToast(createdVaultText(vaultName(vaultId), ending, t), createdVaultToastMs(ending));
    },
    [dismissToast, showToast, t, vaultName],
  );

  /**
   * The attach's answer as its toast. The folder of last time, or a switch
   * that is off, says nothing. `plain`: the vault is a plain-text one, whose
   * folder was being confirmed.
   */
  const reportAttach = useCallback(
    (vaultId: string, answer: AttachAnswer, plain = false) => {
      const name = vaultName(vaultId);
      switch (answer.outcome) {
        case "mounted":
          if (answer.switched) showToast(switchMessage(answer.switched, t, name));
          return;
        case "off":
          return;
        case "driver_missing":
          setDriverPrompt({ vaultId });
          return;
        case "needs_confirmation":
          setFolderConfirms((waiting) =>
            withFolderConfirm(waiting, {
              vaultId,
              path: answer.path,
              folderClass: answer.class,
              plain,
            }),
          );
          return;
        case "unavailable":
          showToast(
            `${t("unlocked_folder.none.unavailable", { name })} ${t(`folder_list.status.${answer.reason}`)}.`,
          );
          return;
        case "unset":
          showToast(t("unlocked_folder.none.unset", { name }));
          return;
        case "failed":
          showToast(t("unlocked_folder.none.failed", { name }));
      }
    },
    [showToast, t, vaultName],
  );

  /**
   * Give an encrypted vault its unlocked folder, outside the one-at-a-time
   * open/close queue: right after its open, or when the app's switch turns
   * on while it is open. Core decides whether a folder is wanted; a close
   * stops the attach. A vault whose attach runs already waits for that one.
   */
  const startAttach = useCallback(
    (vaultId: string) => {
      const attach = lifecycleService.attachUnlockedFolder;
      if (!attach || attachJobsRef.current.has(vaultId)) return;
      const job = newJobId();
      attachJobsRef.current.set(vaultId, job);
      void attach(vaultId, job).then(
        (answer) => {
          if (attachJobsRef.current.get(vaultId) !== job) return;
          attachJobsRef.current.delete(vaultId);
          reportAttach(vaultId, answer);
        },
        (error: unknown) => {
          if (attachJobsRef.current.get(vaultId) !== job) return;
          attachJobsRef.current.delete(vaultId);
          // A close stopped it, or began first: the vault is going away.
          if (
            isVaultSessionGone(error) ||
            (isRpcError(error) && error.code === JOB_ERROR_CODES.STOPPED)
          ) {
            return;
          }
          showToast(t("unlocked_folder.none.failed", { name: vaultName(vaultId) }));
        },
      );
    },
    [lifecycleService, reportAttach, showToast, t, vaultName],
  );

  useAttachWhenFoldersTurnOn(settings.unlocked_folders.when_encrypted, vaultsRef, startAttach);

  /** Approve or decline a pending unlocked-folder destination after unlock. */
  const respondUnlockedFolderConfirm = useCallback(
    (answered: AttachDecision["answer"]) => {
      const prompt = folderConfirmPrompt;
      const attach = lifecycleService.attachUnlockedFolder;
      if (!prompt || !attach || folderConfirmBusy) return;
      setFolderConfirmBusy(true);
      const job = newJobId();
      attachJobsRef.current.set(prompt.vaultId, job);
      void attach(prompt.vaultId, job, { answer: answered, path: prompt.path }).then(
        (answer) => {
          if (attachJobsRef.current.get(prompt.vaultId) === job) {
            attachJobsRef.current.delete(prompt.vaultId);
          }
          setFolderConfirmBusy(false);
          setFolderConfirms((waiting) => withoutFolderConfirm(waiting, prompt.vaultId));
          if (answered !== "reject") {
            reportAttach(prompt.vaultId, answer, prompt.plain);
          } else if (prompt.plain) {
            purgeForVaultClose(prompt.vaultId);
            lifecycleService.clearPasswordInSession(prompt.vaultId);
            setVaultRuntimeState(prompt.vaultId, { session: null, autoClosed: false });
            setPlaceVaultId(prompt.vaultId);
          }
        },
        (error: unknown) => {
          if (attachJobsRef.current.get(prompt.vaultId) === job) {
            attachJobsRef.current.delete(prompt.vaultId);
          }
          setFolderConfirmBusy(false);
          setFolderConfirms((waiting) => withoutFolderConfirm(waiting, prompt.vaultId));
          if (
            isVaultSessionGone(error) ||
            (isRpcError(error) && error.code === JOB_ERROR_CODES.STOPPED)
          ) {
            return;
          }
          showToast(t("unlocked_folder.none.failed", { name: vaultName(prompt.vaultId) }));
        },
      );
    },
    [
      folderConfirmBusy,
      folderConfirmPrompt,
      lifecycleService,
      purgeForVaultClose,
      reportAttach,
      setVaultRuntimeState,
      showToast,
      t,
      vaultName,
    ],
  );

  /** Install the driver the unlocked folder needs, then attach again. */
  const installUnlockedFolderDriver = useCallback(() => {
    const prompt = driverPrompt;
    if (!prompt || driverInstalling) return;
    setDriverInstalling(true);
    const install = here?.system === "windows" ? rpcWinFspInstall : rpcFuseInstall;
    void install()
      .catch(() => false)
      .then((installed) => {
        setDriverInstalling(false);
        setDriverPrompt(null);
        if (installed) startAttach(prompt.vaultId);
        else
          showToast(t("unlocked_folder.none.driver_missing", { name: vaultName(prompt.vaultId) }));
      });
  }, [driverInstalling, driverPrompt, here?.system, showToast, startAttach, t, vaultName]);

  const startOpenPipeline = useCallback(
    (vaultId: string): boolean => {
      if (settingsPersistVaultIdsRef?.current.has(vaultId)) return false;
      if (vaultOpenHeld(vaultId)) return false;
      if (pipeline.isVaultPipelineBusy(vaultId)) return false;
      closingHold.cancel(vaultId);
      pipelineBackgroundRef.current = false;

      return pipeline.start({
        vaultId,
        kind: "open",
        stepCount: lifecycleService.openingStepCount,
        presentation: "background",
        failureMode: "advance",
        runPipeline: async (id, onStep, job) => {
          openedRef.current.set(id, await lifecycleService.runOpeningPipeline(id, onStep, job));
        },
        onComplete: () => {
          if (isCredentialVerifying(vaultId)) {
            clearCredentialVerify(vaultId);
            if (lifecycleRequestRef.current?.vaultId === vaultId) {
              setCredentialBusy(false);
              setCredentialError(null);
            }
          }
          unlockRetainPasswordsRef.current.delete(vaultId);
          if (lifecycleRequestRef.current?.vaultId === vaultId) setLifecycleRequest(null);
          const opened = openedRef.current.get(vaultId);
          openedRef.current.delete(vaultId);
          finishOpenVault(vaultId);
          scheduleOpenFileManagerIfIdle(
            getSettingsSnapshot().ui.lifecycle_open_file_manager_on_open === true &&
              !opened?.unlockedFolderConfirm,
            () => {
              const vault = vaultsRef.current.find((item) => item.id === vaultId);
              if (!vault) return;
              // Force open session — list state may still be mid-commit after finishOpenVault.
              openFromVault({ ...vault, session: "open" });
            },
          );
          notifyPipelineComplete(vaultId, "open");
          if (opened?.switched) {
            showToast(switchMessage(opened.switched, t, vaultName(vaultId)));
          }
          if (opened?.storageReset) {
            // Opened encrypted with no unlocked folder: no attach follows.
            onStorageReset?.(vaultId);
            showToast(
              t(storageResetToastKey(opened.storageReset), { name: vaultName(vaultId) }),
              10000,
            );
          } else {
            if (opened?.importKept) {
              showToast(t("toast.vault_import_kept", { name: vaultName(vaultId) }), 8000);
            }
            const confirm = opened?.unlockedFolderConfirm;
            if (confirm) {
              setFolderConfirms((waiting) =>
                withFolderConfirm(waiting, {
                  vaultId,
                  path: confirm.path,
                  folderClass: confirm.class,
                  plain: true,
                }),
              );
            }
            const row = vaultsRef.current.find((item) => item.id === vaultId);
            if (row && !storageModeIsPlaintext(row.storageMode)) startAttach(vaultId);
          }
          updateBlobs(vaultId);
        },
        onError: (errorI18nKey, error) => {
          openedRef.current.delete(vaultId);
          if (isCredentialVerifying(vaultId)) {
            clearCredentialVerify(vaultId);
            if (lifecycleRequestRef.current?.vaultId === vaultId) {
              setCredentialBusy(false);
            }
          }
          unlockRetainPasswordsRef.current.delete(vaultId);
          lifecycleService.clearPasswordInSession(vaultId);
          // A lost index keeps the row in recovery until a rebuild.
          if (offersVaultRebuild(errorI18nKey)) {
            setVaultRuntimeState(vaultId, { session: "recovery" });
          }
          if (isVaultCredentialChallengeI18nKey(errorI18nKey)) {
            const message = sizedErrorMessage(error, errorI18nKey);
            if (lifecycleRequestRef.current?.vaultId === vaultId) {
              setCredentialError(message);
            } else {
              const name =
                vaultsRef.current.find((item) => item.id === vaultId)?.displayName ?? vaultId;
              showToast(
                t("toast.unlock_challenge_failed", {
                  name,
                  detail: t(message.key, message.params),
                }),
                8000,
              );
            }
            return;
          }
          if (lifecycleRequestRef.current?.vaultId === vaultId) {
            setCredentialError(null);
          }
          if (lifecycleRequestRef.current?.vaultId === vaultId) setLifecycleRequest(null);
          handlePipelineError(vaultId, "open", errorI18nKey, error);
        },
        onStopped: () => {
          // The vault stays closed; the typed password goes with the attempt.
          clearCredentialVerify(vaultId);
          unlockRetainPasswordsRef.current.delete(vaultId);
          lifecycleService.clearPasswordInSession(vaultId);
          if (lifecycleRequestRef.current?.vaultId === vaultId) {
            setCredentialBusy(false);
            setCredentialError(null);
            setLifecycleRequest(null);
          }
          pipelineBackgroundRef.current = false;
          showToast(t("error.job_stopped"));
        },
      });
    },
    [
      clearCredentialVerify,
      closingHold,
      finishOpenVault,
      getSettingsSnapshot,
      handlePipelineError,
      isCredentialVerifying,
      lifecycleService,
      notifyPipelineComplete,
      onStorageReset,
      openFromVault,
      pipeline,
      setLifecycleRequest,
      setVaultRuntimeState,
      settingsPersistVaultIdsRef,
      showToast,
      startAttach,
      t,
      updateBlobs,
      vaultName,
      vaultOpenHeld,
    ],
  );

  /**
   * Open `vaultId` with `password` with no unlock window, as the rebuild of
   * its lost index does once it ends. False when the open cannot start: the
   * vault is busy, or held by other work.
   */
  const openWithPassword = useCallback(
    (vaultId: string, password: string): boolean => {
      lifecycleService.setPasswordInSession(vaultId, password);
      if (startOpenPipeline(vaultId)) return true;
      lifecycleService.clearPasswordInSession(vaultId);
      return false;
    },
    [lifecycleService, startOpenPipeline],
  );

  /**
   * Create or import a vault as a core job. It completes when the vault is
   * made, and when the person stopped its import: core keeps the files that
   * got in, or removes the vault when none did (`removed`). `unreadable`
   * names the files the copy had already failed to read. The toast says which.
   * `onRemoved` runs when it did not complete: it failed, or was stopped
   * before the import answered. A failure keeps files that got in as Import
   * not finished, and a stopped import that could not be sealed is in
   * recovery, so the row comes from the list core answers.
   */
  const startCreatePipeline = useCallback(
    (
      vaultId: string,
      /** Answers how its import ended: what it left out, or the person's stop. */
      runCreate: (job: string) => Promise<CreateEnding>,
      hooks: {
        /** The vault is made; `ending` says what its import left out. */
        onComplete: (ending: CreateEnding) => void;
        onRemoved: () => void;
        /**
         * Whether `error` is a question of the import, which a window asks in
         * place of a toast. The row stays until the person answers it.
         */
        asks: (error: unknown) => boolean;
      },
    ) => {
      let ending: CreateEnding | null = null;
      pipeline.start({
        vaultId,
        kind: "create",
        stepCount: 1,
        presentation: "background",
        failureMode: "advance",
        runPipeline: async (_id, _onStep, job) => {
          ending = await runCreate(job);
        },
        onComplete: () => {
          if (!ending) return;
          hooks.onComplete(ending);
          notifyCreated(vaultId, ending);
        },
        onError: (errorI18nKey, error) => {
          dismissToast();
          if (hooks.asks(error)) return;
          hooks.onRemoved();
          showToast(
            importSpaceShortText(error, t) ??
              insufficientRamText(error, t, { lower: true }) ??
              t(errorI18nKey),
            8000,
          );
        },
        onStopped: () => {
          hooks.onRemoved();
          dismissToast();
          showToast(t("error.job_stopped"));
        },
      });
    },
    [dismissToast, notifyCreated, pipeline, showToast, t],
  );

  const forgetCloseNow = useCallback((vaultId: string): boolean => {
    setBackupStop((current) => (current?.id === vaultId ? null : current));
    const asked = closeNowAskedRef.current.delete(vaultId);
    if (asked) {
      setCloseNowAskedAt((current) => {
        const next = new Map(current);
        next.delete(vaultId);
        return next;
      });
    }
    return asked;
  }, []);

  const hurryRunningClose = useCallback(
    (vaultId: string, backupOnly = false) => {
      if (backupOnly) {
        const request = { id: vaultId, at: Date.now() };
        setBackupStop(request);
        void lifecycleService
          .hurryClose(vaultId, true)
          .catch(() => false)
          .then((heard) => {
            if (!heard) setBackupStop((current) => (current === request ? null : current));
          });
        return;
      }
      closeNowAskedRef.current.add(vaultId);
      setCloseNowAskedAt((current) =>
        current.has(vaultId) ? current : new Map(current).set(vaultId, Date.now()),
      );
      void askCloseToHurry(
        () => lifecycleService.hurryClose(vaultId),
        () => closeNowAskedRef.current.has(vaultId) && pipeline.isVaultPipelineBusy(vaultId),
      );
    },
    [lifecycleService, pipeline],
  );

  type ClosePipelineOpts = {
    source?: "user" | "auto_close";
    /** Close-all shows one summary instead of a toast per queued vault. */
    quietQueue?: boolean;
    /** Save or discard already ran: the drafts may still read as unsaved. An import still blocks. */
    unsavedResolved?: boolean;
    /** Close now: core skips the backup, the closing pass, and the overwrite. */
    now?: boolean;
  };

  /**
   * A close in a Close all ended. True when it belongs to that batch, whose
   * backups in another folder are reported once, by the last close to end.
   */
  const settleCloseAllBackup = useCallback(
    (vaultId: string, switched: FolderSwitch | null): boolean => {
      const batch = closeAllBackupsRef.current;
      if (!batch?.waiting.has(vaultId)) return false;
      batch.waiting.delete(vaultId);
      if (switched) batch.switches.push(switched);
      if (batch.waiting.size > 0) return true;
      closeAllBackupsRef.current = null;
      const message = switchesMessage(batch.switches, t, vaultName);
      if (message) showToast(message, BACKUP_CLOSE_TOAST_MS);
      return true;
    },
    [showToast, t, vaultName],
  );

  const startClosePipeline = useCallback(
    (
      vault: VaultListItem,
      intent: Extract<VaultLifecycleIntent, "close">,
      opts?: ClosePipelineOpts,
    ): boolean => {
      if (pipeline.isVaultPipelineBusy(vault.id)) return false;
      if (closingHold.holdIds.includes(vault.id)) return false;
      // Callers ask first (`closeOrAsk`); idle close saves and waits on its own.
      if (vaultCloseBlocker(getEntry(vault.id), opts?.unsavedResolved === true)) return false;

      const source = opts?.source ?? "user";
      // The file manager goes with the close; the close waits for the layout it writes.
      if (getEntry(vault.id)) dismissFileManager(vault.id);

      const wasOpen = resolveVaultDisplayStatus(vault) === "open";
      closeStartedWhileOpenRef.current.set(vault.id, wasOpen);

      const waiting = pipeline.isRunningNow();

      const started = pipeline.start({
        vaultId: vault.id,
        kind: intent,
        stepCount: lifecycleService.closingStepCount,
        presentation: "background",
        failureMode: "advance",
        runPipeline: async (vaultId, onStep) => {
          // This job owns the flag. Idle close does not keep a sticky toast.
          pipelineBackgroundRef.current = false;
          closingHold.begin(vault.id);
          setVaultRuntimeState(vault.id, { session: "closing" });
          await flushWorkspaceSnapshot(vaultId);
          const outcome = await lifecycleService.runClosingPipeline(
            vaultId,
            onStep,
            opts?.now || closeNowAskedRef.current.has(vaultId)
              ? "now"
              : source === "auto_close"
                ? "auto"
                : "user",
          );
          if (outcome.outsideBackups !== null) onOutsideBackups(vaultId, outcome.outsideBackups);
          plainCloseRef.current = outcome.plain;
          backupFailureRef.current = outcome.backupFailed
            ? (outcome.backupFailure ?? "other")
            : null;
          backupSwitchedRef.current = outcome.backupSwitched;
          backupReasonRef.current = outcome;
        },
        onComplete: () => {
          const immediate = forgetCloseNow(vault.id) || opts?.now === true;
          if (isCredentialVerifying(vault.id)) {
            clearCredentialVerify(vault.id);
            if (lifecycleRequestRef.current?.vaultId === vault.id) {
              setCredentialBusy(false);
              setCredentialError(null);
            }
          }
          if (lifecycleRequestRef.current?.vaultId === vault.id) setLifecycleRequest(null);
          releaseClosedSession(vault.id);
          const summary = plainCloseRef.current;
          plainCloseRef.current = null;
          const backupFailure = backupFailureRef.current;
          backupFailureRef.current = null;
          const backupSwitched = backupSwitchedRef.current;
          backupSwitchedRef.current = null;
          const backupReason = backupReasonRef.current;
          backupReasonRef.current = null;
          const reportedWithCloseAll = settleCloseAllBackup(vault.id, backupSwitched);
          closingHold.settle(
            vault.id,
            () => {
              notifyPipelineComplete(vault.id, intent);
              if (summary && summary.kept > 0) {
                setVaultRuntimeState(vault.id, {
                  session: "recovery",
                  autoClosed: false,
                  plainLeftover: summary.leftover,
                });
              } else {
                revealClosed(vault.id, source === "auto_close");
              }
              // Report a skipped record and backup even during Close all.
              if (backupReason?.persistenceSkipped) {
                showToast(
                  t(persistenceSkippedToastKey(backupReason.persistenceSkipped), {
                    name: vault.displayName,
                  }),
                  BACKUP_CLOSE_TOAST_MS,
                );
                return;
              }
              if (backupFailure) {
                showToast(
                  t(backupCloseFailureToastKey(backupFailure), { name: vault.displayName }),
                  BACKUP_CLOSE_TOAST_MS,
                );
                return;
              }
              if (backupReason?.backupStopped) {
                showToast(
                  t("toast.lock_backup_stopped", { name: vault.displayName }),
                  BACKUP_CLOSE_TOAST_MS,
                );
                return;
              }
              // Data lost on the disk is told even in a Close all.
              if (backupReason && backupReason.backupKept > 0) {
                showToast(
                  t("toast.backup_on_lock.kept_lost_data", { name: vault.displayName }),
                  BACKUP_CLOSE_TOAST_MS,
                );
                return;
              }
              if (backupSwitched && !reportedWithCloseAll) {
                showToast(
                  switchMessage(backupSwitched, t, vault.displayName),
                  BACKUP_CLOSE_TOAST_MS,
                );
                return;
              }
              if (summary && summary.kept > 0) {
                showToast(
                  t("plain.close.kept", {
                    name: vault.displayName,
                    count: String(summary.kept),
                  }),
                  8000,
                );
                return;
              }
              // A Close all stays quiet about why each vault backed up.
              if (backupReason?.backupReason && !reportedWithCloseAll) {
                showToast(
                  t(closeBackupReasonToastKey(backupReason.backupReason), {
                    name: vault.displayName,
                    folder: backupReason.backupFolder ?? "",
                  }),
                  BACKUP_CLOSE_TOAST_MS,
                );
                return;
              }
              if (summary?.backupPinned) showToast(t("plain.close.pinned"));
            },
            { immediate },
          );
        },
        onError: (errorI18nKey, error) => {
          forgetCloseNow(vault.id);
          settleCloseAllBackup(vault.id, null);
          if (isCredentialVerifying(vault.id)) {
            clearCredentialVerify(vault.id);
            if (lifecycleRequestRef.current?.vaultId === vault.id) {
              setCredentialBusy(false);
            }
          }
          if (isVaultCredentialChallengeI18nKey(errorI18nKey)) {
            revertCloseFailure(vault.id);
            const message = sizedErrorMessage(error, errorI18nKey);
            if (lifecycleRequestRef.current?.vaultId === vault.id) {
              setCredentialError(message);
            } else {
              showToast(
                t("toast.lock_challenge_failed", {
                  name: vault.displayName,
                  detail: t(message.key, message.params),
                }),
                8000,
              );
            }
            return;
          }
          if (lifecycleRequestRef.current?.vaultId === vault.id) {
            setCredentialError(null);
          }
          if (lifecycleRequestRef.current?.vaultId === vault.id) setLifecycleRequest(null);
          handlePipelineError(vault.id, intent, errorI18nKey, error);
          if (source === "auto_close") reportIdleCloseFailureRef.current(vault.id);
        },
      });
      if (!started) return false;
      if (waiting && !opts?.quietQueue && source !== "auto_close") {
        showToast(t("toast.pipeline_queued", { name: vault.displayName }));
      }
      return true;
    },
    [
      clearCredentialVerify,
      closingHold,
      forgetCloseNow,
      handlePipelineError,
      isCredentialVerifying,
      notifyPipelineComplete,
      onOutsideBackups,
      pipeline,
      releaseClosedSession,
      revealClosed,
      revertCloseFailure,
      lifecycleService,
      dismissFileManager,
      flushWorkspaceSnapshot,
      getEntry,
      setLifecycleRequest,
      setVaultRuntimeState,
      settleCloseAllBackup,
      showToast,
      t,
    ],
  );

  /**
   * Close by hand: unsaved drafts or a running import ask from the list first,
   * and the file manager stays where it is until the close starts.
   */
  const closeOrAsk = useCallback(
    (vault: VaultListItem, unsavedResolved = false) => {
      const blocker = vaultCloseBlocker(getEntry(vault.id), unsavedResolved);
      if (blocker) {
        setClosePrompt({ blocker, vaultIds: [vault.id], all: false });
        return;
      }
      startClosePipeline(vault, "close", { unsavedResolved });
    },
    [getEntry, startClosePipeline],
  );

  /** After Close and cancel, each vault closes once the file being written lands. */
  const closeAfterImportEnds = useCallback(() => {
    for (const id of closeAfterImportRef.current) {
      if (getEntry(id)?.importInFlight) continue;
      closeAfterImportRef.current.delete(id);
      const vault = vaultsRef.current.find((item) => item.id === id);
      if (vault && resolveVaultDisplayStatus(vault) === "open") closeOrAsk(vault);
    }
  }, [closeOrAsk, getEntry]);

  useEffect(
    () =>
      subscribeFileManager(() => {
        closeAfterImportEnds();
        // The import the prompt asked about ended: nothing is left to answer.
        const prompt = closePromptRef.current;
        if (
          prompt?.blocker === "import" &&
          !prompt.vaultIds.some((id) => getEntry(id)?.importInFlight)
        ) {
          setClosePrompt(null);
        }
      }),
    [closeAfterImportEnds, getEntry, subscribeFileManager],
  );

  const handleLockVault = useCallback(
    (vault: VaultListItem) => {
      if (pipeline.isVaultPipelineBusy(vault.id)) return;
      if (closingHold.holdIds.includes(vault.id)) {
        showToast(t("toast.pipeline_busy"));
        return;
      }
      closeOrAsk(vault);
    },
    [closeOrAsk, closingHold.holdIds, pipeline, showToast, t],
  );

  const closeVaultNow = useCallback(
    (vault: VaultListItem) => {
      const entry = getEntry(vault.id);
      if (entry && hasUnsavedWorkspaceChanges(entry.workspace)) {
        dispatchWorkspace(vault.id, { type: "discard_all_dirty" });
      }
      startClosePipeline(vault, "close", { now: true, unsavedResolved: true });
    },
    [dispatchWorkspace, getEntry, startClosePipeline],
  );

  const handleCloseNow = useCallback(
    (vault: VaultListItem) => {
      // Its close is running or waiting, so nothing is left unsaved to ask about.
      if (pipeline.isVaultPipelineBusy(vault.id)) {
        if (settings.ui.lifecycle_confirm_close_now) {
          setCloseNowPrompt({ vaultId: vault.id, unsaved: false });
        } else {
          hurryRunningClose(vault.id);
        }
        return;
      }
      // That close already ended; only its badge is still up.
      if (closingHold.holdIds.includes(vault.id)) return;
      const entry = getEntry(vault.id);
      const intent = entry ? fileManagerDismissIntent(entry) : "dismiss";
      if (intent === "import_in_progress") {
        showToast(t("toast.lock_now_import_running"));
        return;
      }
      const unsaved = intent === "unsaved";
      if (closeNowNeedsConfirm(settings.ui.lifecycle_confirm_close_now, unsaved)) {
        setCloseNowPrompt({ vaultId: vault.id, unsaved });
        return;
      }
      closeVaultNow(vault);
    },
    [
      closeVaultNow,
      closingHold.holdIds,
      getEntry,
      hurryRunningClose,
      pipeline,
      settings.ui.lifecycle_confirm_close_now,
      showToast,
      t,
    ],
  );

  const confirmCloseNow = useCallback(
    (dontAskAgain: boolean) => {
      setCloseNowPrompt(null);
      const vault = vaultsRef.current.find(
        (item) =>
          item.id === closeNowPrompt?.vaultId && closeNowApplies(resolveVaultDisplayStatus(item)),
      );
      if (!vault) return;
      if (dontAskAgain) void patchSettings({ ui: { lifecycle_confirm_close_now: false } });
      if (pipeline.isVaultPipelineBusy(vault.id)) {
        hurryRunningClose(vault.id);
        return;
      }
      if (getEntry(vault.id)?.importInFlight) {
        showToast(t("toast.lock_now_import_running"));
        return;
      }
      closeVaultNow(vault);
    },
    [
      closeNowPrompt?.vaultId,
      closeVaultNow,
      getEntry,
      hurryRunningClose,
      patchSettings,
      pipeline,
      showToast,
      t,
    ],
  );

  const closeAllOpenVaults = useCallback(
    (opts?: { unsavedResolved?: boolean }) => {
      const generation = ++closeAllGenRef.current;
      const unsavedResolved = opts?.unsavedResolved === true;
      const open = vaultsRef.current.filter((vault) => resolveVaultDisplayStatus(vault) === "open");
      if (!unsavedResolved) {
        const unsaved = open
          .filter((vault) => vaultCloseBlocker(getEntry(vault.id), false) === "unsaved")
          .map((vault) => vault.id);
        if (unsaved.length > 0) {
          setClosePrompt({ blocker: "unsaved", vaultIds: unsaved, all: true });
          return;
        }
      }
      const alreadyRunning = pipeline.isRunningNow();
      const importing: string[] = [];
      const startedIds = new Set<string>();
      let started = 0;
      let queuedName = "";
      for (const vault of open) {
        if (generation !== closeAllGenRef.current) return;
        if (pipeline.isVaultPipelineBusy(vault.id)) continue;
        if (closingHold.holdIds.includes(vault.id)) continue;
        if (vaultCloseBlocker(getEntry(vault.id), unsavedResolved) === "import") {
          importing.push(vault.id);
          continue;
        }
        if (startClosePipeline(vault, "close", { quietQueue: true, unsavedResolved })) {
          started += 1;
          startedIds.add(vault.id);
          queuedName = vault.displayName;
        }
      }
      if (generation !== closeAllGenRef.current) return;
      if (started > 1) closeAllBackupsRef.current = { waiting: startedIds, switches: [] };
      if (importing.length > 0) {
        setClosePrompt({ blocker: "import", vaultIds: importing, all: importing.length > 1 });
      }
      if (started > 1) {
        showToast(t("toast.lock_all_queued", { count: String(started) }));
        return;
      }
      if (started === 1 && alreadyRunning) {
        showToast(t("toast.pipeline_queued", { name: queuedName }));
      }
    },
    [closingHold.holdIds, getEntry, pipeline, showToast, startClosePipeline, t],
  );

  /** The prompt was answered: close what it was for, without asking about drafts again. */
  const continueAfterClosePrompt = useCallback(
    (prompt: VaultClosePrompt) => {
      setClosePrompt(null);
      if (prompt.all) {
        closeAllOpenVaults({ unsavedResolved: true });
        return;
      }
      for (const id of prompt.vaultIds) {
        const vault = vaultsRef.current.find((item) => item.id === id);
        if (vault && !pipeline.isVaultPipelineBusy(id)) closeOrAsk(vault, true);
      }
    },
    [closeAllOpenVaults, closeOrAsk, pipeline],
  );

  const cancelClosePrompt = useCallback(() => {
    closePromptSaveGenRef.current += 1;
    closePromptSaveInFlightRef.current = false;
    setClosePromptSaving(false);
    setClosePrompt(null);
  }, []);

  const timeoutClosePromptSave = useCallback(() => {
    if (!closePromptSaveInFlightRef.current) return;
    closePromptSaveGenRef.current += 1;
    closePromptSaveInFlightRef.current = false;
    setClosePromptSaving(false);
    setClosePromptFailure({ prompt: closePromptRef.current, text: t("error.operation_timed_out") });
  }, [t]);

  const confirmClosePromptDiscard = useCallback(() => {
    const prompt = closePromptRef.current;
    if (!prompt || closePromptSaveInFlightRef.current) return;
    for (const id of prompt.vaultIds) {
      const entry = getEntry(id);
      if (entry && hasUnsavedWorkspaceChanges(entry.workspace)) {
        dispatchWorkspace(id, { type: "discard_all_dirty" });
      }
    }
    continueAfterClosePrompt(prompt);
  }, [continueAfterClosePrompt, dispatchWorkspace, getEntry]);

  /** Writes the drafts of a vault about to close; each file is read again first (`saveDraft`). */
  const draftSaver = useCallback(
    (isCancelled: () => boolean): DraftSaver => ({
      readFile: fs.getFileContent,
      writeFile: fs.setFileContent,
      workspaceOf: (id) => getEntry(id)?.workspace ?? null,
      markSaved: (id, path, content) =>
        dispatchWorkspace(id, { type: "mark_saved", path, content }),
      isCancelled,
    }),
    [dispatchWorkspace, fs, getEntry],
  );

  const confirmClosePromptSave = useCallback(() => {
    const prompt = closePromptRef.current;
    if (!prompt || closePromptSaveInFlightRef.current) return;
    closePromptSaveInFlightRef.current = true;
    const generation = ++closePromptSaveGenRef.current;
    setClosePromptSaving(true);
    setClosePromptFailure(null);
    void (async () => {
      const saved = await saveDirtyVaultDrafts(
        draftSaver(() => generation !== closePromptSaveGenRef.current),
        prompt.vaultIds,
      );
      if (generation !== closePromptSaveGenRef.current || saved.status === "cancelled") return;
      if (saved.status !== "saved") {
        setClosePromptFailure({ prompt, text: draftSaveErrorText(saved, t) });
        return;
      }
      continueAfterClosePrompt(prompt);
    })().finally(() => {
      if (generation !== closePromptSaveGenRef.current) return;
      closePromptSaveInFlightRef.current = false;
      setClosePromptSaving(false);
    });
  }, [continueAfterClosePrompt, draftSaver, t]);

  /** Stop storing the waiting files; each vault closes once the file being written lands. */
  const confirmClosePromptCancelImport = useCallback(() => {
    const prompt = closePromptRef.current;
    if (!prompt) return;
    setClosePrompt(null);
    for (const id of prompt.vaultIds) {
      closeAfterImportRef.current.add(id);
      cancelFileManagerImports(id);
    }
    closeAfterImportEnds();
  }, [cancelFileManagerImports, closeAfterImportEnds]);

  const handleUnlockVault = useCallback(
    (vault: VaultListItem) => {
      // Mid-open or queued open: bring the password modal back with busy UI + retained password.
      if (isVaultOpenJobPending(vault.id, pipeline.run, pipeline.queued)) {
        markCredentialVerify(vault.id);
        setCredentialBusy(true);
        setCredentialError(null);
        setLifecycleRequest({ vaultId: vault.id });
        return;
      }
      if (pipeline.isVaultPipelineBusy(vault.id)) return;
      if (vaultOpenHeld(vault.id)) {
        showToast(t("error.vault_busy"));
        return;
      }
      if (settingsPersistVaultIdsRef?.current.has(vault.id)) return;
      if (resolveVaultDisplayStatus(vault) === "recovery") {
        if (vault.plainLeftover) setRecoveryLeftover(undefined);
        setRecoveryVaultId(vault.id);
        return;
      }
      // An encrypted vault's window opens at once and looks its folder up itself.
      if (!storageModeIsPlaintext(vault.storageMode)) {
        setLifecycleRequest({ vaultId: vault.id });
        return;
      }
      void (async () => {
        try {
          const destination = await rpcVaultUnlockedDestination(vault.id, "plain_text");
          switch (destination.outcome) {
            case "unset":
              setPlaceVaultId(vault.id);
              return;
            case "unavailable":
              showToast(t("error.unlocked_folder_unavailable"));
              return;
            default:
              setLifecycleRequest({ vaultId: vault.id, destination });
          }
        } catch (error) {
          showError(error, "error.unexpected");
        }
      })();
    },
    [
      markCredentialVerify,
      pipeline,
      setLifecycleRequest,
      setRecoveryVaultId,
      settingsPersistVaultIdsRef,
      showError,
      showToast,
      t,
      vaultOpenHeld,
    ],
  );

  const handleExportVault = useCallback(
    (vault: VaultListItem) => {
      if (!vaultService.canExportVault) return;
      if (exportJobVaultId && exportJobVaultId !== vault.id) {
        showToast(t("vault.export.busy"));
        return;
      }
      if (exportJobVaultId === vault.id) {
        setExportVaultId(vault.id);
        return;
      }
      if (!vaultCanExport(vault, pipelineListStatus)) {
        if (isVaultPipelineDisplayBusy(resolveVaultListStatus(vault, pipelineListStatus))) {
          showToast(t("vault.export.blocked_opening"));
          return;
        }
        showToast(t("vault.export.blocked_unlocked"));
        return;
      }
      setExportVaultId(vault.id);
    },
    [
      exportJobVaultId,
      pipelineListStatus,
      setExportVaultId,
      showToast,
      t,
      vaultService.canExportVault,
    ],
  );

  /** Write the export into the folder chosen in its window, named after the vault. */
  const { start: startVaultExport } = vaultExport;
  const handleConfirmExportVault = useCallback(
    (request: VaultExportRequest, destDir: string) => {
      if (!exportVault) return;
      if (startVaultExport(exportVault, request, destDir)) setExportPasswordError(null);
    },
    [exportVault, setExportPasswordError, startVaultExport],
  );

  const showIdleNotice = useCallback(
    (message: string) => {
      idleNoticeAtRef.current = Date.now();
      showToast(message);
    },
    [showToast],
  );

  const lockVaultWhenIdle = useCallback(
    async (vaultId: string, whenBusy: AutoCloseWhenBusy): Promise<IdleLockResult> => {
      const vault = vaultsRef.current.find((item) => item.id === vaultId);
      if (!vault || !canRunIdleAutoClose(vault)) return "wait";
      if (pipeline.isVaultPipelineBusy(vault.id) || closingHold.holdIds.includes(vault.id)) {
        return "wait";
      }
      const entry = getEntry(vault.id);
      const intent = entry ? fileManagerDismissIntent(entry) : "dismiss";
      if (intent === "import_in_progress") {
        // `close`: the import stops, and the next pass closes once it has ended.
        if (whenBusy === "close") {
          cancelFileManagerImports(vault.id, "auto_close");
          return "wait";
        }
        if (!importCloseNoticeRef.current.has(vault.id)) {
          importCloseNoticeRef.current.add(vault.id);
          showIdleNotice(t("toast.auto_lock_after_import", { name: vault.displayName }));
        }
        return "wait";
      }
      importCloseNoticeRef.current.delete(vault.id);
      if (intent === "unsaved") {
        const saved = await saveDirtyVaultDrafts(
          draftSaver(() => false),
          [vault.id],
        );
        if (saved.status !== "saved") {
          showIdleNotice(
            saved.status === "cancelled"
              ? t("modal.file_manager.toast.save_failed")
              : draftSaveErrorText(saved, t),
          );
          return "abort";
        }
      }
      const started = startClosePipeline(vault, "close", {
        source: "auto_close",
        unsavedResolved: true,
      });
      return started ? "started" : "wait";
    },
    [
      cancelFileManagerImports,
      closingHold.holdIds,
      draftSaver,
      getEntry,
      pipeline,
      showIdleNotice,
      startClosePipeline,
      t,
    ],
  );

  const warnBeforeIdleClose = useCallback(
    (warnings: readonly IdleAutoCloseWarning[]): boolean => {
      if (Date.now() - idleNoticeAtRef.current < TOAST_DEFAULT_MS) return false;
      const message = idleWarningText(
        warnings,
        (id) => vaultsRef.current.find((vault) => vault.id === id)?.displayName ?? id,
        (name, secondsLeft) => t("warning.auto_lock_soon", { name, seconds: String(secondsLeft) }),
      );
      if (!message) return true;
      leaveFullscreen();
      showIdleNotice(message);
      return true;
    },
    [showIdleNotice, t],
  );

  const idleAutoClose = useVaultAutoClose({
    vaults,
    keepOpenOnWake: settings.ui.lifecycle_keep_open_on_wake === true,
    onLock: lockVaultWhenIdle,
    onWarn: warnBeforeIdleClose,
  });
  reportIdleCloseFailureRef.current = idleAutoClose.reportIdleCloseFailure;

  const handleLifecycleConfirm = useCallback(
    (password: string) => {
      if (!lifecycleRequest || !lifecycleVault) return;
      const { vaultId } = lifecycleRequest;
      if (vaultOpenHeld(vaultId)) {
        showToast(t("error.vault_busy"));
        return;
      }
      if (pipeline.isVaultPipelineBusy(vaultId)) {
        showToast(t("toast.pipeline_busy"));
        return;
      }
      lifecycleService.setPasswordInSession(vaultId, password);
      unlockRetainPasswordsRef.current.set(vaultId, password);
      setCredentialError(null);
      setCredentialBusy(true);
      markCredentialVerify(vaultId);
      const hadActiveJob = pipeline.isRunningNow();
      const started = startOpenPipeline(vaultId);
      if (!started) {
        clearCredentialVerify(vaultId);
        unlockRetainPasswordsRef.current.delete(vaultId);
        setCredentialBusy(false);
        lifecycleService.clearPasswordInSession(vaultId);
        showToast(t("toast.pipeline_busy"));
        return;
      }
      if (hadActiveJob) {
        showToast(t("toast.pipeline_queued", { name: lifecycleVault.displayName }));
      }
    },
    [
      clearCredentialVerify,
      lifecycleRequest,
      lifecycleService,
      lifecycleVault,
      markCredentialVerify,
      pipeline,
      showToast,
      startOpenPipeline,
      t,
      vaultOpenHeld,
    ],
  );

  const handleRecoveryAction = useCallback(
    (action: PlainRecoveryAction) => {
      if (!recoveryVaultId) return;
      const vaultId = recoveryVaultId;

      if (action.kind === "resume_store") {
        if (pipeline.isVaultPipelineBusy(vaultId)) {
          showToast(t("toast.pipeline_busy"));
          return;
        }
        setRecoveryVaultId(null);
        setCredentialError(null);
        setCredentialBusy(false);
        setLifecycleRequest({ vaultId });
        return;
      }

      // The wipe runs on the row; the window has nothing left to wait for.
      if (startPlainLeftoverRemove(vaultId)) setRecoveryVaultId(null);
      else showToast(t("toast.pipeline_busy"));
    },
    [
      pipeline,
      recoveryVaultId,
      setLifecycleRequest,
      setRecoveryVaultId,
      showToast,
      startPlainLeftoverRemove,
      t,
    ],
  );

  /**
   * Save "Where should the files go?" as a choice or a new row of one list,
   * then open the unlock window, which names that folder and its drive.
   */
  const applyPlace = useCallback(
    async (choice: PlainPlaceChoice, path: string) => {
      if (!placeVaultId || !here) return;
      const vaultId = placeVaultId;
      setPlaceSubmitting(true);
      try {
        const vaultSettings = await rpcVaultConfigGet(vaultId);
        const appSettings = getSettingsSnapshot();
        const place = plainPlaceChanges({
          choice,
          path,
          here,
          appUnlocked: appSettings.unlocked_folders.devices,
          vaultUnlocked: vaultSettings.unlocked_folder.devices,
        });
        if (place.list === "app") {
          await replaceSettings(appSettings, {
            lists: { ...NO_APP_LIST_CHANGES, unlockedFolders: place.changes },
          });
        } else {
          await rpcVaultConfigSave(vaultId, vaultSettings, {
            ...NO_VAULT_LIST_CHANGES,
            unlockedFolder: place.changes,
          });
        }
        setPlaceVaultId(null);
        setLifecycleRequest({ vaultId });
      } catch (error) {
        showError(error, "error.unexpected");
      } finally {
        setPlaceSubmitting(false);
      }
    },
    [getSettingsSnapshot, here, placeVaultId, replaceSettings, setLifecycleRequest, showError],
  );

  const handleVaultDelete = useCallback(
    (vaultId: string) => {
      closingHold.cancel(vaultId);
      purgeForVaultClose(vaultId);
      lifecycleService.clearPasswordInSession(vaultId);
    },
    [closingHold, lifecycleService, purgeForVaultClose],
  );

  const settleHeld = useCallback(
    (apply: boolean) => {
      if (!heldPrompt) return;
      const vaultId = heldPrompt.vaultId;
      setHeldSubmitting(true);
      void rpcVaultPlainDeletions(vaultId, apply)
        .then(() => setHeldPrompt(null))
        .catch((error) => showError(error, "error.unexpected"))
        .finally(() => setHeldSubmitting(false));
    },
    [heldPrompt, showError],
  );

  const placeVault = vaults.find((vault) => vault.id === placeVaultId) ?? null;
  const closeNowVault =
    vaults.find(
      (vault) =>
        vault.id === closeNowPrompt?.vaultId && closeNowApplies(resolveVaultDisplayStatus(vault)),
    ) ?? null;
  // A vault that closed under the window must not bring it back on its next open.
  useEffect(() => {
    if (closeNowPrompt && !closeNowVault) setCloseNowPrompt(null);
  }, [closeNowPrompt, closeNowVault]);

  return {
    pipeline,
    pipelineListStatus,
    startCreatePipeline,
    credentialBusy,
    credentialError,
    abandonCredentialVerify: () => {
      // Only the vault of the window being closed: another vault's unlock may be running.
      const modalVaultId = lifecycleRequest?.vaultId ?? null;
      if (modalVaultId && isCredentialVerifying(modalVaultId)) {
        if (pipeline.isVaultPipelineBusy(modalVaultId)) {
          pipelineBackgroundRef.current = true;
        } else {
          lifecycleService.clearPasswordInSession(modalVaultId);
          unlockRetainPasswordsRef.current.delete(modalVaultId);
        }
        clearCredentialVerify(modalVaultId);
      }
      setCredentialBusy(false);
      setCredentialError(null);
    },
    credentialFieldPassword: lifecycleVault
      ? unlockRetainPasswordsRef.current.get(lifecycleVault.id)
      : undefined,
    handleLockVault,
    handleCloseNow,
    /** Tell this vault's running or waiting close to finish the Close now way. */
    hurryRunningClose,
    backupStop,
    closeNowAskedAt,
    closeNowVault,
    closeNowUnsaved: closeNowPrompt?.unsaved === true,
    closeNowAsks: settings.ui.lifecycle_confirm_close_now,
    cancelCloseNow: () => setCloseNowPrompt(null),
    confirmCloseNow,
    closeAllOpenVaults,
    closePrompt,
    closePromptVaultName:
      closePrompt && !closePrompt.all
        ? vaults.find((vault) => vault.id === closePrompt.vaultIds[0])?.displayName
        : undefined,
    closePromptSaving,
    closePromptError:
      closePromptFailure?.prompt === closePrompt ? (closePromptFailure?.text ?? null) : null,
    cancelClosePrompt,
    confirmClosePromptDiscard,
    confirmClosePromptSave,
    confirmClosePromptCancelImport,
    timeoutClosePromptSave,
    handleUnlockVault,
    openWithPassword,
    handleExportVault,
    handleConfirmExportVault,
    /** The vault export in flight; it keeps running whether its window is open or not. */
    exportJob: vaultExport.job,
    handleStopExportVault: vaultExport.stop,
    /** The wipe of a leftover folder in flight; its row shows `recovering`. */
    plainLeftoverRemoveJob: plainLeftoverRemove.job,
    stopVaultWork,
    handleLifecycleConfirm,
    handleRecoveryAction,
    handleVaultDelete,
    recoveryLeftover,
    placeOpen: placeVaultId !== null,
    placeVaultName: placeVault?.displayName ?? "",
    placeAppChoices: appConfigEditAllowed("unlocked_folders", vaults, pipelineListStatus),
    placeAppUnlocked: settings.unlocked_folders.devices,
    placeVaultUnlocked,
    placeSubmitting,
    onPlaceClose: () => {
      if (!placeSubmitting) setPlaceVaultId(null);
    },
    onPlaceContinue: (choice: PlainPlaceChoice, path: string) => {
      void applyPlace(choice, path);
    },
    heldOpen: heldPrompt !== null,
    heldCount: heldPrompt?.count ?? 0,
    heldPaths: heldPrompt?.paths ?? [],
    heldSubmitting,
    onHeldApply: () => settleHeld(true),
    onHeldRestore: () => settleHeld(false),
    driverPromptVaultName: driverPrompt ? vaultName(driverPrompt.vaultId) : null,
    driverKind: here?.system === "windows" ? ("winfsp" as const) : ("fuse" as const),
    driverInstalling,
    onDriverInstall: installUnlockedFolderDriver,
    onDriverDismiss: () => {
      if (!driverInstalling) setDriverPrompt(null);
    },
    folderConfirmPrompt,
    folderConfirmVaultName: folderConfirmPrompt ? vaultName(folderConfirmPrompt.vaultId) : null,
    folderConfirmBusy,
    onFolderConfirmApprove: (dontAskAgain: boolean) =>
      respondUnlockedFolderConfirm(dontAskAgain ? "approve_always" : "approve"),
    onFolderConfirmReject: () => respondUnlockedFolderConfirm("reject"),
  };
}
