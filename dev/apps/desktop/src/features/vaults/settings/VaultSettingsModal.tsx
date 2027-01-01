import { FolderSessionDraft, useFolderSessionDraft } from "@upriv/shared/react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  Button,
  ContentSkeleton,
  JobProgressBar,
  JobStopButton,
  Modal,
  PasswordInput,
} from "@/components/ui";
import { useTranslation, type I18nKey } from "@/i18n";
import { useRevealWhen } from "@/hooks/useRevealWhen";
import {
  useOperationLimit,
  usePasswordWeakness,
  useVaultChangeScreens,
  type PasswordChangeJob,
  type PasswordChangeOutcome,
  type KdfChangeJob,
  type KdfChangeOutcome,
  type StorageChangeJob,
  type StorageChangeOutcome,
} from "@upriv/shared/react";
import {
  hereDevice,
  useDataFolderPath,
  useDeviceInfo,
  useDeviceRegistry,
  useOtherBackups,
  type OtherBackups,
} from "@upriv/shared/react";
import {
  useBackupService,
  useDataFolderService,
  useDeviceService,
  useFolderListService,
  useVaultService,
} from "@/platform/services";
import {
  SettingsField,
  VaultChangeKdfFields,
  VaultChangePasswordFields,
  VaultChangeStorageFields,
  VaultSettingsBackupSection,
  VaultSettingsClipboardSection,
  VaultSettingsCloseSection,
  VaultSettingsUnlockedFolderSection,
  VaultSettingsVaultSection,
  VaultSettingsGroupSection,
  VaultSettingsOverwritingSection,
  VaultSettingsSection,
  useUnlockedFolderDriver,
  type UnlockedFolderDriver,
} from "@/components/settings";
import { useAppSettingsContext } from "@/features/app/settings";
import { useVaultSettings } from "./hooks/useVaultSettings";
import type {
  ChangeVaultPasswordInput,
  CreateVaultGroupAssignment,
  VaultEditHold,
  VaultGroup,
  VaultListItem,
  VaultRenameResult,
  VaultSettingsAreaId,
  VaultSettings,
  VaultSettingsListPatch,
  VaultSettingsSectionId,
  VaultPipelineListStatus,
  KdfCost,
  AppSettings,
  ErrorMessage,
  TakenVaultName,
  HereDevice,
  VaultStorage,
} from "@upriv/shared";
import {
  PASSWORD_WEAKNESS_I18N_KEYS,
  fixedBackupFolders,
  ROW_ARM_CONFIRM_AFTER_MS,
  VAULT_BACKUP_LIST,
  VAULT_UNLOCKED_LIST,
  isEmptyVaultListChanges,
  encryptedFolderOn,
  encryptedFolderUnchosen,
  listDraftBlocks,
  listsSavedNotice,
  storageModeIsPlaintext,
  requireVaultEditLockedI18nKey,
  vaultFolderLists,
  vaultListChanges,
  vaultPublicText,
  NO_VAULT_GROUPS,
  isVaultInHiddenGroup,
  resolveVaultListStatus,
  normalizeVaultSettings,
  peekVaultSettings,
  vaultSettingsEqual,
  vaultSettingsEqualIgnoringIdentity,
  vaultSettingsAreaTitleKey,
  VAULT_SETTINGS_MENU_ICON,
  VAULT_SETTINGS_SECTIONS,
  vaultSettingsToListPatch,
  vaultSettingsIdentityListPatch,
  vaultEditAllowed,
  vaultEditHold,
  validateDisplayName,
  vaultNameTakenMessage,
  vaultRenameMessage,
  vaultRowControls,
  rebaseQuietLockedVaultSettings,
  normalizeStoredName,
  jobStepCopy,
} from "@upriv/shared";
import { desktopErrorI18nKey } from "@/lib/errorMessages";
import { onEnterPress } from "@/lib/enterPress";

/** A Save still in flight, or one that failed, which the window shows again on reopen. */
type PendingSave = {
  vaultId: string;
  area: VaultSettingsAreaId;
  /** The values being saved, or the ones that did not save. */
  settings: VaultSettings | null;
  /** `null` while it runs; the error line once it failed. */
  failure: string | null;
};

interface VaultSettingsModalProps {
  vault: VaultListItem | null;
  /** Which settings screen the gear menu opened. */
  area: VaultSettingsAreaId | null;
  open: boolean;
  onClose: () => void;
  /** List pipeline — gates quiet vs closed edits (see edit-policy). */
  pipelineListStatus?: VaultPipelineListStatus;
  groups?: readonly VaultGroup[];
  /** The names a vault cannot take, those of the list included. */
  takenNames: readonly TakenVaultName[];
  onVaultSettingsSaved?: (vaultId: string, patch: VaultSettingsListPatch) => void;
  /** A rename landed; `takeOthers` takes the backups that are not on record here too. */
  onRenamed?: (renamed: VaultRenameResult, takeOthers: boolean) => void;
  /** Block Open/Unlock for these vault ids while a save of their settings runs. */
  onPersistBusyChange?: (vaultIds: readonly string[] | null) => void;
  onCommitGroupAssignment?: (
    vaultId: string,
    assignment: CreateVaultGroupAssignment,
  ) => Promise<void> | void;
  /** List toast: what a save did, and why one failed after this window closed. */
  onNotice: (message: string, durationMs?: number) => void;
  /** The password change or Finish in flight; the list owns it. */
  passwordJob?: PasswordChangeJob | null;
  /** How the last password change or Finish ended. */
  passwordOutcome?: PasswordChangeOutcome | null;
  /** False while another change runs. */
  onChangePassword?: (vaultId: string, input: Omit<ChangeVaultPasswordInput, "job">) => boolean;
  onFinishPasswordChange?: (vaultId: string, password: string) => boolean;
  onStopPasswordChange?: () => void;
  /** The Unlock effort change in flight; the list owns it. */
  kdfJob?: KdfChangeJob | null;
  /** How the last Unlock effort change ended. */
  kdfOutcome?: KdfChangeOutcome | null;
  onChangeKdf?: (vaultId: string, password: string, kdf: KdfCost) => boolean;
  onStopKdfChange?: () => void;
  /** The Storage change in flight; the list owns it. */
  storageJob?: StorageChangeJob | null;
  /** How the last Storage change ended. */
  storageOutcome?: StorageChangeOutcome | null;
  onChangeStorage?: (vaultId: string, password: string, storage: VaultStorage) => boolean;
  onStopStorageChange?: () => void;
}

export function VaultSettingsModal({
  vault,
  area,
  open,
  onClose,
  pipelineListStatus = {},
  groups = NO_VAULT_GROUPS,
  takenNames,
  onVaultSettingsSaved,
  onRenamed,
  onPersistBusyChange,
  onCommitGroupAssignment,
  onNotice: notice,
  passwordJob = null,
  passwordOutcome = null,
  onChangePassword,
  onFinishPasswordChange,
  onStopPasswordChange,
  kdfJob = null,
  kdfOutcome = null,
  onChangeKdf,
  onStopKdfChange,
  storageJob = null,
  storageOutcome = null,
  onChangeStorage,
  onStopStorageChange,
}: VaultSettingsModalProps) {
  const { t, locale } = useTranslation();
  const {
    settings: appSettings,
    showHiddenVaultsSession,
    reloadSettings,
  } = useAppSettingsContext();
  const vaultService = useVaultService();
  const deviceRegistry = useDeviceRegistry();
  const deviceInfo = useDeviceInfo(useDeviceService());
  const here = hereDevice(deviceInfo);
  const driver = useUnlockedFolderDriver(open, deviceInfo);
  const hereIdRef = useRef(here?.id ?? null);
  hereIdRef.current = here?.id ?? null;
  const dataFolderPath = useDataFolderPath(useDataFolderService(), locale, open);
  const vaultId = vault?.id ?? null;
  const activeArea = open ? area : null;
  const { settings, loading, loadError, replaceSettings, invalidateLoad, retryLoad } =
    useVaultSettings(vaultId, open);

  const [draft, setDraft] = useState<VaultSettings | null>(null);
  const [saveConfirmOpen, setSaveConfirmOpen] = useState(false);
  const saveConfirmAtRef = useRef(0);
  const [discardConfirmOpen, setDiscardConfirmOpen] = useState(false);
  const [selectedGroupId, setSelectedGroupId] = useState("");
  const [newGroupName, setNewGroupName] = useState("");
  const [sectionBusy, setSectionBusy] = useState(false);
  /** Outlives closing the window: a save keeps running and its result still applies. */
  const [pendingSave, setPendingSave] = useState<PendingSave | null>(null);
  const [loadTimedOut, setLoadTimedOut] = useState(false);
  /** Invalidates a submit that ran past `OPERATION_LIMIT_MS`. */
  const sectionBusyGenRef = useRef(0);
  /** Sync lock — React `sectionBusy` paints too late for double-click. */
  const submitInFlightRef = useRef(false);
  const openRef = useRef(open);
  const vaultIdRef = useRef(vaultId);
  openRef.current = open;
  vaultIdRef.current = vaultId;

  const openedForVaultRef = useRef<string | null>(null);
  const draftTouchedRef = useRef(false);
  const [seededFor, setSeededFor] = useState<string | null>(null);
  /** Skip draft wipe / settings reload when save remounts onto the new id. */
  const identityMigratingRef = useRef(false);
  const identityMigratingToRef = useRef<string | null>(null);
  /** True after `vault_rename` returns; timeout must not treat identity as failed. */
  const renameCommittedRef = useRef(false);
  const groupsRef = useRef(groups);
  groupsRef.current = groups;
  const showHiddenVaults = appSettings.ui.always_show_hidden_vaults || showHiddenVaultsSession;
  const hiddenLocked = Boolean(vault && isVaultInHiddenGroup(groups, vault.id));

  const lockDraftHidden = useCallback(() => {
    setDraft((current) => {
      if (!current || current.vault.hidden) return current;
      return { ...current, vault: { ...current.vault, hidden: true } };
    });
    if (settings && !settings.vault.hidden) {
      replaceSettings({ ...settings, vault: { ...settings.vault, hidden: true } });
    }
  }, [settings, replaceSettings]);

  useEffect(() => {
    if (!hiddenLocked) return;
    lockDraftHidden();
  }, [hiddenLocked, lockDraftHidden]);

  const vaultListStatus = vault ? resolveVaultListStatus(vault, pipelineListStatus) : "closed";
  const settingsSaveBlocked = Boolean(
    vault && vaultRowControls(vault, pipelineListStatus).settingsSaveBlocked,
  );
  const editHold = vault ? vaultEditHold(vault, pipelineListStatus) : {};
  const editAllowed = (target: Parameters<typeof vaultEditAllowed>[0]) =>
    vault != null && vaultEditAllowed(target, vault, pipelineListStatus);
  const displayNameLocked = !editAllowed("vault.display_name");
  /** This device's unlocked folder group and the encrypted switch — `vault_quiet`. */
  const unlockedLocked = !editAllowed("unlocked_folder");
  /** Sealed unlocked-folder confirmation toggle — `vault_open` (needs session key). */
  const unlockedConfirmLocked = !editAllowed("unlocked_folder.confirm_changes");
  /** The password change, Unlock effort, and storage — `vault_closed`. */
  const changeBlocked = !editAllowed("action.change_password");
  /** Finish also runs on the recovery row an unfinished change makes. */
  const finishBlocked = !editAllowed("action.finish_password_change");

  const baseline = useMemo(() => (settings ? normalizeVaultSettings(settings) : null), [settings]);

  const baselineGroupId = useMemo(
    () => (vaultId ? (groups.find((group) => group.vaults.includes(vaultId))?.id ?? "") : ""),
    [groups, vaultId],
  );

  const pendingGroupName = normalizeStoredName(newGroupName);
  const groupDirty = pendingGroupName.length > 0 || selectedGroupId !== baselineGroupId;

  const sessionDraft = useFolderSessionDraft({
    service: useFolderListService(),
    open: activeArea === "general" && vaultId !== null,
    vault: vaultId,
    hereId: here?.id ?? null,
    saved: vaultFolderLists(baseline),
    draft: vaultFolderLists(draft ?? baseline),
    onEdit: () => {
      setSaveConfirmOpen(false);
      setDiscardConfirmOpen(false);
    },
  });
  const settingsDirty = useMemo(
    () => Boolean(draft && baseline && !vaultSettingsEqual(draft, baseline)),
    [draft, baseline],
  );
  const generalDirty = settingsDirty || sessionDraft.dirty;
  const displayNameProblem =
    draft && baseline
      ? vaultRenameMessage(baseline.vault, draft.vault.display_name, takenNames)
      : null;

  const newName =
    draft && !displayNameLocked && !displayNameProblem ? draft.vault.display_name : null;
  const otherBackups = useOtherBackups(useBackupService(), vaultId, here?.id ?? null, newName);
  const takesOthers = otherBackups.taken;

  const dismissFooterConfirm = useCallback(() => {
    setDiscardConfirmOpen(false);
    setSaveConfirmOpen(false);
  }, []);

  const changes = useVaultChangeScreens({
    open,
    vaultId,
    area,
    vaultListStatus,
    // The list row already read `header/vault.header`; unknown is not the default.
    kdf: vault?.kdf,
    storage: baseline?.storage ?? null,
    passwordChangeUnfinished: vault?.passwordChange === "unfinished",
    passwordChange: {
      job: passwordJob,
      outcome: passwordOutcome,
      change: onChangePassword,
      finish: onFinishPasswordChange,
      stop: onStopPasswordChange,
    },
    kdfChange: {
      job: kdfJob,
      outcome: kdfOutcome,
      change: onChangeKdf,
      stop: onStopKdfChange,
    },
    storageChange: {
      job: storageJob,
      outcome: storageOutcome,
      change: onChangeStorage,
      stop: onStopStorageChange,
    },
    t,
    errorKey: (error) => desktopErrorI18nKey(error, "error.settings_save_failed"),
    notice,
    dismissConfirm: dismissFooterConfirm,
  });
  const { password: passwordScreen, kdf: kdfScreen, storage: storageScreen } = changes;
  /** A change starting here brings its progress into view. */
  const changeProgressRef = useRevealWhen<HTMLDivElement>(Boolean(changes.active?.job));
  const finishPasswordId = useId();

  const areaDirty =
    activeArea === "general"
      ? generalDirty
      : activeArea === "group"
        ? groupDirty
        : (changes.active?.dirty ?? false);

  const vaultText = useMemo(
    () => vaultPublicText({ displayName: vault?.displayName ?? "" }),
    [vault?.displayName],
  );
  const passwordWeakness = usePasswordWeakness(
    passwordScreen.fields.newPassword,
    vaultText,
    passwordScreen.fields.currentPassword,
  );

  useEffect(() => {
    if (!open || !vaultId) return;
    if (openedForVaultRef.current === vaultId) return;
    if (identityMigratingRef.current) {
      const skip = identityMigratingToRef.current === vaultId;
      identityMigratingRef.current = false;
      identityMigratingToRef.current = null;
      if (skip) {
        openedForVaultRef.current = vaultId;
        return;
      }
    }
    openedForVaultRef.current = vaultId;
    setSelectedGroupId(groupsRef.current.find((group) => group.vaults.includes(vaultId))?.id ?? "");
    setNewGroupName("");
  }, [open, vaultId]);

  useEffect(() => {
    if (!open || !settings || !vaultId) return;
    if (openedForVaultRef.current !== vaultId) return;
    setDraft((current) => {
      const next = normalizeVaultSettings(settings);
      if (draftTouchedRef.current && current) return current;
      return next;
    });
  }, [open, vaultId, settings]);

  useEffect(() => {
    if (!open) {
      identityMigratingRef.current = false;
      identityMigratingToRef.current = null;
      setDraft(null);
      openedForVaultRef.current = null;
      setSaveConfirmOpen(false);
      setDiscardConfirmOpen(false);
      setSelectedGroupId("");
      setNewGroupName("");
      setLoadTimedOut(false);
    }
  }, [open]);

  useEffect(() => {
    if (!areaDirty) setSaveConfirmOpen(false);
  }, [areaDirty]);

  const saveGeneral = useCallback(
    async (next: VaultSettings) => {
      if (!vaultId || !baseline || !vault || !vaultService.canPersistSettings) return;
      if (vaultRowControls(vault, pipelineListStatus).settingsSaveBlocked) return;
      if (submitInFlightRef.current) return;
      submitInFlightRef.current = true;
      const rebased = rebaseQuietLockedVaultSettings(next, baseline, vault, pipelineListStatus);
      const normalized = normalizeVaultSettings(rebased);
      const locked = Boolean(vaultId && isVaultInHiddenGroup(groupsRef.current, vaultId));
      let toSave =
        locked && !normalized.vault.hidden
          ? { ...normalized, vault: { ...normalized.vault, hidden: true } }
          : normalized;
      const generation = (sectionBusyGenRef.current += 1);
      setSectionBusy(true);
      const fromId = vaultId;
      setPendingSave({ vaultId: fromId, area: "general", settings: toSave, failure: null });
      let failure: string | null = null;
      renameCommittedRef.current = false;
      let renamedIdentity: { id: string; displayName: string } | null = null;
      /** The window still shows this vault; otherwise the outcome is a list toast. */
      const showing = () =>
        openRef.current &&
        (vaultIdRef.current === fromId || vaultIdRef.current === renamedIdentity?.id);
      onPersistBusyChange?.([fromId]);
      try {
        const nameDirty =
          toSave.vault.display_name !== normalizeStoredName(baseline.vault.display_name);
        if (nameDirty) {
          const problem = vaultRenameMessage(baseline.vault, toSave.vault.display_name, takenNames);
          if (problem) {
            failure = t(problem.key, problem.params);
            return;
          }
          const renamed = await vaultService.rename(fromId, toSave.vault.display_name);
          toSave = {
            ...toSave,
            vault: {
              ...toSave.vault,
              id: renamed.id,
              display_name: renamed.displayName,
            },
          };
          renamedIdentity = { id: renamed.id, displayName: renamed.displayName };
          renameCommittedRef.current = true;
          onRenamed?.(renamed, takesOthers);
          if (renamed.id !== fromId) {
            identityMigratingRef.current = true;
            identityMigratingToRef.current = renamed.id;
            onPersistBusyChange?.([fromId, renamed.id]);
          }
          const stale = generation !== sectionBusyGenRef.current;
          if (!stale) {
            const identityBaseline = {
              ...baseline,
              vault: {
                ...baseline.vault,
                id: renamed.id,
                display_name: renamed.displayName,
              },
            };
            replaceSettings(identityBaseline);
            setDraft(toSave);
          }
          if (stale) {
            onVaultSettingsSaved?.(
              fromId,
              vaultSettingsIdentityListPatch(baseline, renamed.id, renamed.displayName),
            );
            return;
          }
        }
        const otherDirty = !vaultSettingsEqualIgnoringIdentity(baseline, toSave);
        if (!nameDirty && !otherDirty && !sessionDraft.dirty) return;
        let left: string | null = null;
        if (otherDirty) {
          // This device's unlocked folder group keeps its rows while the vault is not quiet.
          const lists = vaultListChanges(baseline, toSave, hereIdRef.current, {
            unlockedHere: unlockedLocked,
          });
          const saved = await vaultService.registerSettings(toSave.vault.id, toSave, lists);
          left = listsSavedNotice(saved, t, (id) => id);
          if (!isEmptyVaultListChanges(lists)) {
            await reloadSettings();
            // Core applied the change to the lists as the file held them: read them back.
            toSave = (await vaultService.getSettings(toSave.vault.id)) ?? toSave;
          }
        }
        await sessionDraft.commit(toSave.vault.id);
        onVaultSettingsSaved?.(fromId, vaultSettingsToListPatch(toSave));
        if (generation !== sectionBusyGenRef.current) {
          if (left) notice(left);
          return;
        }
        const saved = t("toast.settings_saved_for", { name: toSave.vault.display_name });
        if (left) notice(`${saved} ${left}`, 8000);
        else notice(saved);
        if (showing()) onClose();
      } catch (error) {
        if (renamedIdentity) {
          onVaultSettingsSaved?.(
            fromId,
            vaultSettingsIdentityListPatch(
              baseline,
              renamedIdentity.id,
              renamedIdentity.displayName,
            ),
          );
        }
        if (generation !== sectionBusyGenRef.current) return;
        const name = toSave.vault.display_name;
        const taken = vaultNameTakenMessage(error, name, deviceRegistry, t);
        failure = taken
          ? t(taken.key, taken.params)
          : t(desktopErrorI18nKey(error, "error.settings_save_failed"));
        if (!showing()) notice(failure);
      } finally {
        onPersistBusyChange?.(null);
        submitInFlightRef.current = false;
        renameCommittedRef.current = false;
        if (generation === sectionBusyGenRef.current) {
          setSectionBusy(false);
          const savedId = renamedIdentity?.id ?? fromId;
          setPendingSave(
            failure ? { vaultId: savedId, area: "general", settings: toSave, failure } : null,
          );
        }
      }
    },
    [
      sessionDraft,
      reloadSettings,
      vaultId,
      baseline,
      vault,
      pipelineListStatus,
      replaceSettings,
      onVaultSettingsSaved,
      onRenamed,
      takesOthers,
      onPersistBusyChange,
      notice,
      onClose,
      t,
      takenNames,
      vaultService,
      deviceRegistry,
      unlockedLocked,
    ],
  );

  const persistGroupAssignment = useCallback(async () => {
    if (!vaultId || !groupDirty) return;
    if (submitInFlightRef.current) return;
    submitInFlightRef.current = true;
    const generation = (sectionBusyGenRef.current += 1);
    setSectionBusy(true);
    const forId = vaultId;
    const name = vault?.displayName ?? forId;
    setPendingSave({ vaultId: forId, area: "group", settings: null, failure: null });
    let failure: string | null = null;
    const showing = () => openRef.current && vaultIdRef.current === forId;
    try {
      const assignment: CreateVaultGroupAssignment = pendingGroupName
        ? { kind: "create", displayName: pendingGroupName }
        : selectedGroupId
          ? { kind: "existing", groupId: selectedGroupId }
          : { kind: "none" };
      await onCommitGroupAssignment?.(forId, assignment);
      if (generation !== sectionBusyGenRef.current) return;
      notice(t("toast.settings_saved_for", { name }));
      if (showing()) onClose();
    } catch (error) {
      if (generation !== sectionBusyGenRef.current) return;
      failure = t(desktopErrorI18nKey(error, "error.settings_save_failed"));
      if (!showing()) notice(failure);
    } finally {
      submitInFlightRef.current = false;
      if (generation === sectionBusyGenRef.current) {
        setSectionBusy(false);
        setPendingSave(failure ? { vaultId: forId, area: "group", settings: null, failure } : null);
      }
    }
  }, [
    vaultId,
    vault?.displayName,
    groupDirty,
    pendingGroupName,
    selectedGroupId,
    onCommitGroupAssignment,
    notice,
    onClose,
    t,
  ]);

  const submitLimit = useOperationLimit(sectionBusy);
  const settingsLoading = Boolean(open && vaultId && loading && !loadTimedOut);
  const loadLimit = useOperationLimit(settingsLoading);

  useEffect(() => {
    if (!loadLimit.timedOut || !settingsLoading) return;
    invalidateLoad();
    setLoadTimedOut(true);
  }, [loadLimit.timedOut, settingsLoading, invalidateLoad]);

  useEffect(() => {
    if (!submitLimit.timedOut || !sectionBusy) return;
    sectionBusyGenRef.current += 1;
    submitInFlightRef.current = false;
    setSectionBusy(false);
    if (!pendingSave || renameCommittedRef.current) {
      setPendingSave(null);
      return;
    }
    const failure = t("error.operation_timed_out");
    setPendingSave({ ...pendingSave, failure });
    if (!openRef.current || vaultIdRef.current !== pendingSave.vaultId) notice(failure);
  }, [submitLimit.timedOut, sectionBusy, pendingSave, notice, t]);

  const formSettings = draft ?? settings;
  if (open && vaultId && seededFor !== vaultId) {
    const migrating = identityMigratingRef.current && identityMigratingToRef.current === vaultId;
    if (!migrating) {
      // A save still running, or one that failed, shows its values again.
      const pending = pendingSave?.vaultId === vaultId ? pendingSave.settings : null;
      draftTouchedRef.current = pending !== null;
      const remembered = pending ?? peekVaultSettings(vaultId);
      setDraft(remembered ? normalizeVaultSettings(remembered) : null);
    }
    setSeededFor(vaultId);
  }
  if (!open && seededFor !== null) {
    setSeededFor(null);
  }

  /** An edit: why the last save of this vault failed no longer fits what the window shows. */
  const clearSaveFailure = useCallback(() => {
    setPendingSave((current) =>
      current && current.failure !== null && current.vaultId === vaultIdRef.current
        ? null
        : current,
    );
  }, []);

  const patchDraft = useCallback(
    <S extends keyof VaultSettings>(section: S, patch: Partial<VaultSettings[S]>) => {
      draftTouchedRef.current = true;
      setDiscardConfirmOpen(false);
      setSaveConfirmOpen(false);
      clearSaveFailure();
      setDraft((current) => {
        if (!current) return current;

        if (section === "vault" && "display_name" in patch && displayNameLocked) {
          return current;
        }
        if (section === "unlocked_folder" && "when_encrypted" in patch && unlockedLocked) {
          return current;
        }
        if (section === "unlocked_folder" && "confirm_changes" in patch && unlockedConfirmLocked) {
          return current;
        }

        return {
          ...current,
          [section]: { ...current[section], ...patch },
        };
      });
    },
    [clearSaveFailure, displayNameLocked, unlockedLocked, unlockedConfirmLocked],
  );

  const resetActiveAreaDraft = () => {
    if (activeArea === "general") {
      if (baseline) setDraft(baseline);
    } else if (activeArea === "group") {
      setSelectedGroupId(baselineGroupId);
      setNewGroupName("");
    } else {
      changes.active?.reset();
    }
  };

  /** A save in flight keeps running; its outcome comes back as a list toast. */
  const handleCloseModal = () => {
    setSaveConfirmOpen(false);
    setDiscardConfirmOpen(false);
    onClose();
  };

  const requestCloseModal = () => {
    // Values already being saved are not unsaved.
    if (sectionBusy) {
      handleCloseModal();
      return;
    }
    // A change running here goes on after the window closes.
    if (changes.active?.job) {
      onClose();
      return;
    }
    if (discardConfirmOpen || saveConfirmOpen) {
      dismissFooterConfirm();
      return;
    }
    if (activeArea && areaDirty) {
      setDiscardConfirmOpen(true);
      return;
    }
    handleCloseModal();
  };

  const handleDiscardConfirmed = () => {
    if (sectionBusy) return;
    resetActiveAreaDraft();
    clearSaveFailure();
    setDiscardConfirmOpen(false);
    handleCloseModal();
  };

  const hereId = here?.id ?? null;
  /** The vault should get an unlocked folder on this device, and none is chosen. */
  const unlockedUnchosen = (settings: VaultSettings) =>
    !storageModeIsPlaintext(settings.storage.mode) &&
    encryptedFolderUnchosen(appSettings.unlocked_folders, settings.unlocked_folder, here);
  /**
   * A row of a list misses its path, or names one it may not, or this draft
   * leaves the vault with no unlocked folder here. The app's own switch and
   * list never hold a vault's save.
   */
  const listsBlocked = Boolean(
    activeArea === "general" &&
    draft &&
    baseline &&
    ((driver.pending &&
      !storageModeIsPlaintext(draft.storage.mode) &&
      draft.unlocked_folder.when_encrypted !== baseline.unlocked_folder.when_encrypted &&
      encryptedFolderOn(appSettings.unlocked_folders, draft.unlocked_folder)) ||
      (unlockedUnchosen(draft) && !unlockedUnchosen(baseline)) ||
      listDraftBlocks(
        baseline.unlocked_folder.devices,
        draft.unlocked_folder.devices,
        VAULT_UNLOCKED_LIST,
        hereId,
      ) ||
      // A row may not repeat the data folder nor its upriv-backups.
      listDraftBlocks(
        baseline.backup.devices,
        draft.backup.devices,
        VAULT_BACKUP_LIST,
        hereId,
        here ? fixedBackupFolders(here.system, dataFolderPath) : [],
      )),
  );

  const handleSaveClick = () => {
    if (settingsSaveBlocked) return;
    if (!activeArea || !areaDirty || sectionBusy || listsBlocked) return;

    if (activeArea === "general" && displayNameProblem) return;
    if (activeArea === "group" && pendingGroupName) {
      const validation = validateDisplayName(pendingGroupName);
      if (validation) return;
    }
    dismissFooterConfirm();
    saveConfirmAtRef.current = Date.now();
    setSaveConfirmOpen(true);
  };

  const handleConfirmSave = () => {
    if (settingsSaveBlocked) return;
    if (!activeArea || sectionBusy) return;
    if (activeArea === "general") {
      if (!draft || !generalDirty || listsBlocked) return;
      dismissFooterConfirm();
      void saveGeneral(draft);
      return;
    }
    if (activeArea === "group") {
      dismissFooterConfirm();
      void persistGroupAssignment();
      return;
    }
    // The second half of a double press is no confirmation.
    if (Date.now() - saveConfirmAtRef.current < ROW_ARM_CONFIRM_AFTER_MS) return;
    changes.active?.submit();
  };

  if (!open || !vault || !activeArea) return null;

  const modalTitle = t(vaultSettingsAreaTitleKey(activeArea));

  const changeScreen = changes.active;
  /** The change this screen started, while it runs. */
  const changeJobHere = changeScreen?.job ?? null;
  const pendingHere = pendingSave?.vaultId === vaultId && pendingSave.area === activeArea;
  /** The save in flight belongs to this vault and screen; otherwise it is another change. */
  const savingHere = pendingHere && pendingSave?.failure === null;
  const saveFailure = pendingHere ? (pendingSave?.failure ?? null) : null;

  const saveLabel = changeScreen
    ? t(saveConfirmOpen ? changeScreen.confirmLabelKey : changeScreen.labelKey)
    : saveConfirmOpen
      ? t("modal.vault_settings.save_confirm_action")
      : t("modal.vault_settings.save");

  const saveDisabled =
    settingsSaveBlocked ||
    sectionBusy ||
    !areaDirty ||
    listsBlocked ||
    (activeArea === "general" && !vaultService.canPersistSettings) ||
    (changeScreen !== null && !changeScreen.canSubmit);

  /** The footer's main button, and Enter in a change screen's last field. */
  const primaryAction = () => {
    if (saveDisabled) return;
    if (saveConfirmOpen) handleConfirmSave();
    else handleSaveClick();
  };

  const confirmCopy = changeScreen
    ? t(changeScreen.confirmKey)
    : activeArea === "group"
      ? t("modal.vault_settings.area.group_save_confirm")
      : t("modal.vault_settings.save_confirm");
  /** What the confirmation warns of: a new password that is easy to guess, or a lower effort. */
  const confirmRiskKey =
    activeArea === "password" && passwordWeakness
      ? PASSWORD_WEAKNESS_I18N_KEYS[passwordWeakness]
      : (changeScreen?.riskKey ?? null);

  // While a change runs its progress takes the screen's place, as an export's
  // does, and the window shows it; once it ends, the list closes the window.
  const changeProgress = changeJobHere ? (
    <div ref={changeProgressRef} className="space-y-1.5">
      <JobProgressBar
        progress={changeJobHere.progress}
        startedAt={changeJobHere.startedAt}
        label={modalTitle}
        copy={jobStepCopy(changeJobHere.progress, "job.step.unlocking")}
        stages={changeScreen?.progressStages}
      />
      {activeArea === "kdf" && changeJobHere.progress?.step === "updating_key_copies" ? (
        <p className="text-xs leading-relaxed text-on-surface-variant">
          {t("vault.change_kdf.key_copies_running")}
        </p>
      ) : null}
    </div>
  ) : null;

  const footer =
    activeArea === "group" || formSettings ? (
      <div className="flex flex-col gap-3">
        <div className="text-sm" aria-live="polite">
          {discardConfirmOpen ? (
            <p className="text-on-surface-variant">{t("modal.vault_settings.discard_confirm")}</p>
          ) : saveConfirmOpen ? (
            <>
              <p className="text-on-surface-variant">{confirmCopy}</p>
              {confirmRiskKey ? (
                <p className="text-on-error-container">{t(confirmRiskKey)}</p>
              ) : null}
            </>
          ) : sectionBusy && pendingSave !== null && submitLimit.visible ? (
            <p className="text-on-surface-variant" role="status">
              {savingHere
                ? t("modal.vault_settings.saving")
                : t("modal.vault_settings.saving_other")}
            </p>
          ) : saveFailure ? (
            <p className="text-on-error-container" role="alert">
              {saveFailure}
            </p>
          ) : null}
        </div>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-end">
          <div className="flex shrink-0 flex-col gap-2 sm:flex-row-reverse sm:flex-wrap sm:justify-end [&_button]:w-full sm:[&_button]:w-auto">
            {discardConfirmOpen ? (
              <>
                <Button
                  variant="danger"
                  size="md"
                  disabled={sectionBusy}
                  onClick={handleDiscardConfirmed}
                >
                  {t("modal.vault_settings.discard_confirm_action")}
                </Button>
                <Button
                  variant="ghost"
                  size="md"
                  disabled={sectionBusy}
                  onClick={dismissFooterConfirm}
                >
                  {t("modal.vault_settings.discard_keep_editing")}
                </Button>
              </>
            ) : changeScreen && changeJobHere ? (
              <JobStopButton
                stoppingSince={changeJobHere.stoppingSince}
                stoppable={changeJobHere.progress?.stoppable ?? true}
                onStop={changeScreen.stop}
              />
            ) : (
              <>
                <Button
                  // As an armed Stop: red, and it says what the next press does.
                  variant={changeScreen && saveConfirmOpen ? "danger" : "primary"}
                  size="md"
                  disabled={saveDisabled}
                  onClick={primaryAction}
                >
                  {saveLabel}
                </Button>
                {saveConfirmOpen ? (
                  <Button
                    variant="ghost"
                    size="md"
                    disabled={sectionBusy}
                    onClick={dismissFooterConfirm}
                  >
                    {t("modal.vault_settings.save_cancel")}
                  </Button>
                ) : null}
              </>
            )}
          </div>
        </div>
      </div>
    ) : undefined;

  const modal = (
    <Modal
      open={open}
      title={modalTitle}
      titleIcon={VAULT_SETTINGS_MENU_ICON[activeArea]}
      contextTitle={vault.displayName}
      onClose={requestCloseModal}
      panelClassName="max-w-3xl"
      footer={footer}
    >
      <div
        className="space-y-1.5 sm:space-y-2"
        onPointerDown={() => {
          if (discardConfirmOpen || saveConfirmOpen) dismissFooterConfirm();
        }}
      >
        {activeArea === "group" ? (
          <div className="space-y-3">
            <VaultSettingsGroupSection
              groups={groups}
              includeHidden={showHiddenVaults}
              selectedGroupId={selectedGroupId}
              newGroupName={newGroupName}
              newNameHint={t("modal.vault_settings.field.group.new_name_help")}
              onSelectedGroupIdChange={(groupId) => {
                setSelectedGroupId(groupId);
                setNewGroupName("");
                dismissFooterConfirm();
                clearSaveFailure();
              }}
              onNewGroupNameChange={(name) => {
                setNewGroupName(name);
                dismissFooterConfirm();
                clearSaveFailure();
              }}
            />
          </div>
        ) : loadTimedOut ? (
          <div className="py-10 text-center text-sm text-on-surface-variant">
            <p role="alert">{t("loading.timed_out")}</p>
            <div className="mt-4 flex justify-center">
              <Button
                variant="primary"
                size="md"
                onClick={() => {
                  setLoadTimedOut(false);
                  retryLoad();
                }}
              >
                {t("action.retry")}
              </Button>
            </div>
          </div>
        ) : loadError && !formSettings ? (
          <div className="py-10 text-center text-sm text-on-surface-variant">
            <p role="alert">{t(desktopErrorI18nKey(loadError))}</p>
            <div className="mt-4 flex justify-center">
              <Button variant="primary" size="md" onClick={retryLoad}>
                {t("action.retry")}
              </Button>
            </div>
          </div>
        ) : formSettings ? (
          <>
            {activeArea === "general" ? (
              <>
                {VAULT_SETTINGS_SECTIONS.map((sectionId) => (
                  <VaultSettingsSection
                    key={sectionId}
                    title={t(`modal.vault_settings.section.${sectionId}` as I18nKey)}
                  >
                    {renderGeneralSection(
                      sectionId,
                      formSettings,
                      patchDraft,
                      {
                        displayNameLocked,
                        displayNameProblem,
                        otherBackups,
                        hiddenLocked,
                        editHold,
                        unlockedLockedHint: unlockedLocked
                          ? t(requireVaultEditLockedI18nKey("unlocked_folder", editHold))
                          : null,
                        unlockedConfirmLockedHint: unlockedConfirmLocked
                          ? t(
                              requireVaultEditLockedI18nKey(
                                "unlocked_folder.confirm_changes",
                                editHold,
                              ),
                            )
                          : null,
                      },
                      {
                        app: appSettings,
                        driver,
                        saved: baseline ?? formSettings,
                        here,
                        vaultId: vault.id,
                      },
                    )}
                  </VaultSettingsSection>
                ))}
              </>
            ) : changeProgress ? (
              changeProgress
            ) : activeArea === "password" ? (
              <div className="space-y-3">
                {passwordScreen.mode === "finish" ? (
                  <>
                    <p className="text-sm leading-relaxed text-on-surface-variant">
                      {t("vault.change_password.unfinished")}
                    </p>
                    <p className="text-sm leading-relaxed text-on-surface-variant">
                      {t("vault.change_password.finish_help")}
                    </p>
                    <SettingsField
                      label={t("vault.change_password.finish_password")}
                      htmlFor={finishPasswordId}
                      disabled={finishBlocked}
                    >
                      <PasswordInput
                        id={finishPasswordId}
                        value={passwordScreen.finishPassword}
                        autoFocus
                        disabled={finishBlocked}
                        aria-invalid={passwordScreen.passwordFieldError ? true : undefined}
                        onChange={(event) => passwordScreen.editFinishPassword(event.target.value)}
                        onKeyDown={onEnterPress(primaryAction)}
                        autoComplete="current-password"
                      />
                      {passwordScreen.passwordFieldError ? (
                        <p role="alert" className="text-xs text-on-error-container">
                          {passwordScreen.passwordFieldError}
                        </p>
                      ) : null}
                    </SettingsField>
                    {passwordScreen.formError ? (
                      <p className="text-xs text-on-error-container">{passwordScreen.formError}</p>
                    ) : null}
                  </>
                ) : (
                  <>
                    <p className="text-sm leading-relaxed text-on-surface-variant">
                      {t("modal.vault_settings.change_password_help")}
                    </p>
                    <p className="text-sm font-medium text-on-error-container">
                      {t("warning.password_loss")}
                    </p>
                    <ul className="list-disc space-y-1 pl-5 text-xs leading-relaxed text-on-surface-variant">
                      <li>{t("vault.change_password.stop_note")}</li>
                      <li>{t("vault.change_password.crash_note")}</li>
                      <li>{t("vault.change_password.unreadable_note")}</li>
                      <li>{t("warning.password_change_backups")}</li>
                    </ul>
                    <VaultChangePasswordFields
                      key={vaultId}
                      fields={passwordScreen.fields}
                      weakness={passwordWeakness}
                      vaultText={vaultText}
                      backUpFirst={passwordScreen.backUpFirst}
                      onBackUpFirstChange={passwordScreen.setBackUpFirst}
                      blocked={changeBlocked}
                      passwordFieldError={passwordScreen.passwordFieldError}
                      onChange={passwordScreen.edit}
                      error={passwordScreen.formError}
                      onEnter={primaryAction}
                    />
                  </>
                )}
              </div>
            ) : activeArea === "kdf" ? (
              kdfScreen.fields && kdfScreen.current !== undefined ? (
                <VaultChangeKdfFields
                  current={kdfScreen.current}
                  blocked={changeBlocked}
                  fields={kdfScreen.fields}
                  riskKey={kdfScreen.riskKey}
                  passwordFieldError={kdfScreen.passwordFieldError}
                  onChange={kdfScreen.edit}
                  error={kdfScreen.formError}
                  onEnter={primaryAction}
                />
              ) : (
                // The list row has not read the header's cost yet.
                <ContentSkeleton label={t("modal.info.loading")} />
              )
            ) : activeArea === "storage" && storageScreen.fields && storageScreen.current ? (
              <VaultChangeStorageFields
                vaultId={vault.id}
                current={storageScreen.current}
                blocked={changeBlocked}
                fields={storageScreen.fields}
                passwordFieldError={storageScreen.passwordFieldError}
                onChange={storageScreen.edit}
                error={storageScreen.formError}
                onEnter={primaryAction}
              />
            ) : null}
          </>
        ) : (
          <ContentSkeleton label={t("modal.info.loading")} />
        )}
      </div>
    </Modal>
  );
  return (
    <FolderSessionDraft.Provider value={sessionDraft.drafts}>{modal}</FolderSessionDraft.Provider>
  );
}

function renderGeneralSection(
  sectionId: VaultSettingsSectionId,
  draft: VaultSettings,
  patchDraft: <S extends keyof VaultSettings>(section: S, patch: Partial<VaultSettings[S]>) => void,
  locks: {
    displayNameLocked: boolean;
    displayNameProblem: ErrorMessage | null;
    otherBackups: OtherBackups;
    hiddenLocked: boolean;
    editHold: VaultEditHold;
    /** Why this device's unlocked folder group cannot change now. */
    unlockedLockedHint: string | null;
    /** Why `confirm` cannot change now (only editable while the vault is open). */
    unlockedConfirmLockedHint: string | null;
  },
  lists: {
    app: AppSettings;
    /** The settings as loaded: a save sends the lists' change from here. */
    saved: VaultSettings;
    driver: UnlockedFolderDriver;
    here: HereDevice | null;
    vaultId: string;
  },
) {
  switch (sectionId) {
    case "vault":
      return (
        <VaultSettingsVaultSection
          settings={draft.vault}
          hiddenLocked={locks.hiddenLocked}
          displayNameLocked={locks.displayNameLocked}
          displayNameProblem={locks.displayNameProblem}
          otherBackups={locks.otherBackups}
          editHold={locks.editHold}
          onChange={(patch) => patchDraft("vault", patch)}
          fileManager={draft.file_manager}
          onFileManagerChange={(patch) => patchDraft("file_manager", patch)}
        />
      );
    case "unlocked_folder":
      return (
        <VaultSettingsUnlockedFolderSection
          driver={lists.driver}
          settings={draft.unlocked_folder}
          saved={lists.saved.unlocked_folder}
          here={lists.here}
          vaultId={lists.vaultId}
          appUnlocked={lists.app.unlocked_folders}
          plaintext={draft.storage.mode === "plain_text"}
          lockedHint={locks.unlockedLockedHint}
          confirmLockedHint={locks.unlockedConfirmLockedHint}
          onChange={(patch) => patchDraft("unlocked_folder", patch)}
        />
      );
    case "auto_close":
      return (
        <VaultSettingsCloseSection
          autoClose={draft.auto_close}
          onAutoCloseChange={(patch) => patchDraft("auto_close", patch)}
        />
      );
    case "clipboard":
      return (
        <VaultSettingsClipboardSection
          clipboard={draft.clipboard}
          onClipboardChange={(patch) => patchDraft("clipboard", patch)}
        />
      );
    case "backup":
      return (
        <VaultSettingsBackupSection
          settings={draft.backup}
          saved={lists.saved.backup.devices}
          here={lists.here}
          vaultId={lists.vaultId}
          appBackups={lists.app.backup_folders}
          onChange={(patch) => patchDraft("backup", patch)}
        />
      );
    case "overwriting":
      return (
        <VaultSettingsOverwritingSection
          settings={draft.security}
          plaintext={draft.storage.mode === "plain_text"}
          onChange={(patch) => patchDraft("security", patch)}
        />
      );
  }
}
