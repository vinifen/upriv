import { FolderSessionDraft, useFolderSessionDraft } from "@upriv/shared/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Keyboard, StyleSheet, Text, View } from "react-native";
import {
  PASSWORD_WEAKNESS_I18N_KEYS,
  ROW_ARM_CONFIRM_AFTER_MS,
  type ChangeVaultPasswordInput,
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
  vaultSettingsToListPatch,
  vaultSettingsIdentityListPatch,
  vaultEditAllowed,
  VAULT_BACKUP_LIST,
  VAULT_UNLOCKED_LIST,
  isEmptyVaultListChanges,
  listDraftBlocks,
  listsSavedNotice,
  requireVaultEditLockedI18nKey,
  vaultFolderLists,
  vaultListChanges,
  vaultEditHold,
  validateDisplayName,
  vaultNameTakenMessage,
  vaultRenameMessage,
  vaultRowControls,
  rebaseQuietLockedVaultSettings,
  normalizeStoredName,
  jobStepCopy,
  type CreateVaultGroupAssignment,
  type TakenVaultName,
  type VaultGroup,
  type VaultListItem,
  type VaultRenameResult,
  type VaultPipelineListStatus,
  type VaultSettingsAreaId,
  type VaultSettings,
  type VaultStorage,
  type KdfCost,
} from "@upriv/shared";
import { hereDevice, useDeviceInfo, useDeviceRegistry, useOtherBackups } from "@upriv/shared/react";
import {
  useBackupService,
  useDeviceService,
  useFolderListService,
  useVaultService,
} from "@/platform/services";
import { useTranslation } from "@/i18n";
import { mobileErrorI18nKey } from "@/lib/errorMessages";
import {
  Button,
  ContentSkeleton,
  JobProgressBar,
  JobStopButton,
  Modal,
  ModalFooterActions,
} from "@/components/ui";
import {
  useOperationLimit,
  usePasswordWeakness,
  useVaultChangeScreens,
  type KdfChangeJob,
  type KdfChangeOutcome,
  type PasswordChangeJob,
  type PasswordChangeOutcome,
  type StorageChangeJob,
  type StorageChangeOutcome,
} from "@upriv/shared/react";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";
import {
  FieldHint,
  FieldLabel,
  PasswordInput,
  VaultChangeKdfFields,
  VaultChangePasswordFields,
} from "@/components/settings";
import { shownPath } from "@/components/folder-list";
import { useAppSettingsContext } from "@/features/app/settings";
import { useOpeningFocus } from "@/hooks/useOpeningFocus";
import { VaultChangeStorageFields } from "./VaultChangeStorageFields";
import { VaultSettingsForm, VaultSettingsGroupSection } from "./vaultSettingsForm";
import { useTapNotPan } from "@/components/ui/ScrimDismiss";

function cloneSettings(settings: VaultSettings): VaultSettings {
  return JSON.parse(JSON.stringify(settings)) as VaultSettings;
}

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
  /** List pipeline — blocks KDF/password/storage changes while open/opening/closing. */
  pipelineListStatus?: VaultPipelineListStatus;
  onSaved: (vaultId: string, patch: ReturnType<typeof vaultSettingsToListPatch>) => void;
  /** A rename landed; `takeOthers` takes the backups that are not on record here too. */
  onRenamed?: (renamed: VaultRenameResult, takeOthers: boolean) => void;
  onPersistBusyChange?: (vaultIds: readonly string[] | null) => void;
  /** List toast: what a save did, and why one failed after this window closed. */
  showToast: (message: string, durationMs?: number) => void;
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
  groups?: readonly VaultGroup[];
  /** The names a vault cannot take, those of the list included. */
  takenNames: readonly TakenVaultName[];
  onCommitGroupAssignment?: (
    vaultId: string,
    assignment: CreateVaultGroupAssignment,
  ) => Promise<void> | void;
}

export function VaultSettingsModal({
  vault,
  area,
  open,
  onClose,
  pipelineListStatus = {},
  onSaved,
  onRenamed,
  onPersistBusyChange,
  showToast,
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
  groups = NO_VAULT_GROUPS,
  takenNames,
  onCommitGroupAssignment,
}: VaultSettingsModalProps) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  const vaultService = useVaultService();
  const deviceRegistry = useDeviceRegistry();
  const here = hereDevice(useDeviceInfo(useDeviceService()));
  const hereIdRef = useRef(here?.id ?? null);
  hereIdRef.current = here?.id ?? null;
  const {
    settings: appSettings,
    showHiddenVaultsSession,
    reloadSettings,
  } = useAppSettingsContext();
  const vaultId = vault?.id ?? null;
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
  const activeArea = open ? area : null;

  const [draft, setDraft] = useState<VaultSettings | null>(null);
  const [baseline, setBaseline] = useState<VaultSettings | null>(null);
  const [busy, setBusy] = useState(false);
  /** Outlives closing the window: a save keeps running and its result still applies. */
  const [pendingSave, setPendingSave] = useState<PendingSave | null>(null);
  /** Invalidates a submit that ran past `OPERATION_LIMIT_MS`. */
  const busyGenRef = useRef(0);
  /** Sync lock — React `busy` paints too late for double-click. */
  const submitInFlightRef = useRef(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadTimedOut, setLoadTimedOut] = useState(false);
  const [saveConfirmOpen, setSaveConfirmOpen] = useState(false);
  const saveConfirmAtRef = useRef(0);
  const [discardConfirmOpen, setDiscardConfirmOpen] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [selectedGroupId, setSelectedGroupId] = useState("");
  const [newGroupName, setNewGroupName] = useState("");
  const showHiddenVaults = appSettings.ui.always_show_hidden_vaults || showHiddenVaultsSession;
  const hiddenLocked = Boolean(vault && isVaultInHiddenGroup(groups, vault.id));
  const lockDraftHidden = useCallback(() => {
    const withHidden = (current: VaultSettings | null) => {
      if (!current || current.vault.hidden) return current;
      return { ...current, vault: { ...current.vault, hidden: true } };
    };
    setDraft(withHidden);
    setBaseline(withHidden);
  }, []);

  useEffect(() => {
    if (!hiddenLocked) return;
    lockDraftHidden();
  }, [hiddenLocked, lockDraftHidden]);
  const openRef = useRef(open);
  const vaultIdRef = useRef(vaultId);
  openRef.current = open;
  vaultIdRef.current = vaultId;

  const loadGen = useRef(0);
  /** Draft object seeded from the last read. A different object means the user edited. */
  const settingsSeedRef = useRef<VaultSettings | null>(null);
  const [seededFor, setSeededFor] = useState<string | null>(null);
  const groupsRef = useRef(groups);
  groupsRef.current = groups;
  const identityMigratingRef = useRef(false);
  const identityMigratingToRef = useRef<string | null>(null);
  const renameCommittedRef = useRef(false);

  if (open && vaultId && seededFor !== vaultId) {
    const migrating = identityMigratingRef.current && identityMigratingToRef.current === vaultId;
    if (!migrating) {
      const remembered = peekVaultSettings(vaultId);
      const seededBaseline = remembered ? cloneSettings(normalizeVaultSettings(remembered)) : null;
      // A save still running, or one that failed, shows its values again.
      const pending = pendingSave?.vaultId === vaultId ? pendingSave.settings : null;
      if (pending) {
        const shown = cloneSettings(normalizeVaultSettings(pending));
        // A seed other than the draft marks it edited, so the settings read keeps it.
        settingsSeedRef.current = cloneSettings(shown);
        setBaseline(seededBaseline);
        setDraft(shown);
      } else if (seededBaseline) {
        const shown = cloneSettings(seededBaseline);
        settingsSeedRef.current = shown;
        setBaseline(seededBaseline);
        setDraft(shown);
      } else {
        settingsSeedRef.current = null;
        setDraft(null);
        setBaseline(null);
      }
    }
    setSeededFor(vaultId);
  }
  if (!open && seededFor !== null) {
    setSeededFor(null);
  }

  const loading = Boolean(open && vaultId && !draft && !loadError && !loadTimedOut);
  const loadLimit = useOperationLimit(loading);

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
    errorKey: (error) => mobileErrorI18nKey(error, "error.settings_save_failed"),
    notice: showToast,
    dismissConfirm: dismissFooterConfirm,
  });
  const { password: passwordScreen, kdf: kdfScreen, storage: storageScreen } = changes;
  const finishPasswordRef = useOpeningFocus(
    passwordScreen.finishPassword,
    activeArea === "password" && passwordScreen.mode === "finish",
  );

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

  const reload = useCallback(() => {
    setLoadAttempt((n) => n + 1);
  }, []);

  useEffect(() => {
    if (!open || !vaultId) {
      identityMigratingRef.current = false;
      identityMigratingToRef.current = null;
      loadGen.current += 1;
      settingsSeedRef.current = null;
      setDraft(null);
      setBaseline(null);
      setLoadError(null);
      setLoadTimedOut(false);
      setSaveConfirmOpen(false);
      setDiscardConfirmOpen(false);
      setSelectedGroupId("");
      setNewGroupName("");
      return;
    }

    if (identityMigratingRef.current) {
      const skip = identityMigratingToRef.current === vaultId;
      identityMigratingRef.current = false;
      identityMigratingToRef.current = null;
      if (skip) return;
    }

    let cancelled = false;
    const gen = ++loadGen.current;
    setLoadError(null);
    setLoadTimedOut(false);
    setSelectedGroupId(groupsRef.current.find((group) => group.vaults.includes(vaultId))?.id ?? "");
    setNewGroupName("");
    const apply = (settings: VaultSettings) => {
      const normalized = cloneSettings(normalizeVaultSettings(settings));
      setBaseline(cloneSettings(normalized));
      setDraft((current) => {
        if (settingsSeedRef.current && current && current !== settingsSeedRef.current) {
          return current;
        }
        const next = cloneSettings(normalized);
        settingsSeedRef.current = next;
        return next;
      });
    };

    void vaultService
      .getSettings(vaultId)
      .then((settings) => {
        if (cancelled || gen !== loadGen.current) return;
        if (!settings) {
          setLoadError(t("error.unexpected"));
          return;
        }
        apply(settings);
      })
      .catch((caught) => {
        if (cancelled || gen !== loadGen.current) return;
        setLoadError(t(mobileErrorI18nKey(caught)));
      });

    return () => {
      cancelled = true;
    };
  }, [open, vaultId, vaultService, loadAttempt, t]);

  useEffect(() => {
    if (!loadLimit.timedOut) return;
    loadGen.current += 1;
    setLoadTimedOut(true);
  }, [loadLimit.timedOut]);

  useEffect(() => {
    if (!areaDirty) setSaveConfirmOpen(false);
  }, [areaDirty]);

  const dismissConfirmOnBodyTap = useTapNotPan(
    dismissFooterConfirm,
    discardConfirmOpen || saveConfirmOpen,
  );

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

  const submitLimit = useOperationLimit(busy);

  useEffect(() => {
    if (!submitLimit.timedOut || !busy) return;
    busyGenRef.current += 1;
    submitInFlightRef.current = false;
    setBusy(false);
    if (!pendingSave || renameCommittedRef.current) {
      setPendingSave(null);
      return;
    }
    const failure = t("error.operation_timed_out");
    setPendingSave({ ...pendingSave, failure });
    if (!openRef.current || vaultIdRef.current !== pendingSave.vaultId) showToast(failure);
  }, [submitLimit.timedOut, busy, pendingSave, showToast, t]);

  const saveGeneral = useCallback(async () => {
    if (!vault || !draft || busy || !generalDirty || !baseline || !vaultService.canPersistSettings)
      return;
    if (vaultRowControls(vault, pipelineListStatus).settingsSaveBlocked) return;
    if (submitInFlightRef.current) return;
    submitInFlightRef.current = true;
    const generation = (busyGenRef.current += 1);
    setBusy(true);
    const fromId = vault.id;
    const rebased = rebaseQuietLockedVaultSettings(draft, baseline, vault, pipelineListStatus);
    const normalized = normalizeVaultSettings(rebased);
    const locked = isVaultInHiddenGroup(groupsRef.current, fromId);
    let toSave =
      locked && !normalized.vault.hidden
        ? { ...normalized, vault: { ...normalized.vault, hidden: true } }
        : normalized;
    setPendingSave({ vaultId: fromId, area: "general", settings: toSave, failure: null });
    let failure: string | null = null;
    let renamedIdentity: { id: string; displayName: string } | null = null;
    renameCommittedRef.current = false;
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
        const stale = generation !== busyGenRef.current;
        if (stale) {
          onSaved(
            fromId,
            vaultSettingsIdentityListPatch(baseline, renamed.id, renamed.displayName),
          );
          return;
        }
        if (showing()) {
          if (renamed.id !== fromId) {
            identityMigratingRef.current = true;
            identityMigratingToRef.current = renamed.id;
          }
          setBaseline({
            ...baseline,
            vault: {
              ...baseline.vault,
              id: renamed.id,
              display_name: renamed.displayName,
            },
          });
          setDraft(toSave);
        }
        if (renamed.id !== fromId) onPersistBusyChange?.([fromId, renamed.id]);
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
      onSaved(fromId, vaultSettingsToListPatch(toSave));
      if (generation !== busyGenRef.current) {
        if (left) showToast(left);
        return;
      }
      if (showing()) onClose();
      const saved = t("toast.settings_saved_for", { name: toSave.vault.display_name });
      if (left) showToast(`${saved} ${left}`, 8000);
      else showToast(saved);
    } catch (caught) {
      if (renamedIdentity) {
        onSaved(
          fromId,
          vaultSettingsIdentityListPatch(baseline, renamedIdentity.id, renamedIdentity.displayName),
        );
      }
      if (generation !== busyGenRef.current) return;
      const name = toSave.vault.display_name;
      const taken = vaultNameTakenMessage(caught, name, deviceRegistry, t, shownPath);
      failure = taken
        ? t(taken.key, taken.params)
        : t(mobileErrorI18nKey(caught, "error.settings_save_failed"));
      if (!showing()) showToast(failure);
    } finally {
      onPersistBusyChange?.(null);
      submitInFlightRef.current = false;
      renameCommittedRef.current = false;
      if (generation === busyGenRef.current) {
        setBusy(false);
        const savedId = renamedIdentity?.id ?? fromId;
        setPendingSave(
          failure ? { vaultId: savedId, area: "general", settings: toSave, failure } : null,
        );
      }
    }
  }, [
    sessionDraft,
    reloadSettings,
    vault,
    draft,
    busy,
    generalDirty,
    baseline,
    pipelineListStatus,
    vaultService,
    deviceRegistry,
    onSaved,
    onRenamed,
    takesOthers,
    onPersistBusyChange,
    onClose,
    showToast,
    t,
    takenNames,
    unlockedLocked,
  ]);

  const persistGroupAssignment = useCallback(async () => {
    if (!vault || busy || !groupDirty) return;
    if (submitInFlightRef.current) return;
    submitInFlightRef.current = true;
    const generation = (busyGenRef.current += 1);
    setBusy(true);
    const forId = vault.id;
    const name = vault.displayName;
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
      if (generation !== busyGenRef.current) return;
      if (showing()) onClose();
      showToast(t("toast.settings_saved_for", { name }));
    } catch (caught) {
      if (generation !== busyGenRef.current) return;
      failure = t(mobileErrorI18nKey(caught, "error.settings_save_failed"));
      if (!showing()) showToast(failure);
    } finally {
      submitInFlightRef.current = false;
      if (generation === busyGenRef.current) {
        setBusy(false);
        setPendingSave(failure ? { vaultId: forId, area: "group", settings: null, failure } : null);
      }
    }
  }, [
    vault,
    busy,
    groupDirty,
    pendingGroupName,
    selectedGroupId,
    onCommitGroupAssignment,
    onClose,
    showToast,
    t,
  ]);

  const resetActiveAreaDraft = () => {
    if (activeArea === "general") {
      if (baseline) setDraft(cloneSettings(baseline));
    } else if (activeArea === "group") {
      setSelectedGroupId(baselineGroupId);
      setNewGroupName("");
    } else {
      changes.active?.reset();
    }
  };

  /** A save in flight keeps running; its outcome comes back as a list toast. */
  const handleCloseModal = useCallback(() => {
    setSaveConfirmOpen(false);
    setDiscardConfirmOpen(false);
    onClose();
  }, [onClose]);

  const requestCloseModal = () => {
    // Values already being saved are not unsaved.
    if (busy) {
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
    if (busy) return;
    resetActiveAreaDraft();
    clearSaveFailure();
    setDiscardConfirmOpen(false);
    handleCloseModal();
  };

  const handleSaveClick = () => {
    if (settingsSaveBlocked) return;
    if (!activeArea || !areaDirty || busy) return;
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
    if (!activeArea || busy) return;
    if (activeArea === "general") {
      dismissFooterConfirm();
      void saveGeneral();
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
  const pendingHere = pendingSave?.vaultId === vault.id && pendingSave.area === activeArea;
  /** The save in flight belongs to this vault and screen; otherwise it is another change. */
  const savingHere = pendingHere && pendingSave?.failure === null;
  const saveFailure = pendingHere ? (pendingSave?.failure ?? null) : null;

  const saveLabel = changeScreen
    ? t(saveConfirmOpen ? changeScreen.confirmLabelKey : changeScreen.labelKey)
    : saveConfirmOpen
      ? t("modal.vault_settings.save_confirm_action")
      : t("modal.vault_settings.save");

  const hereId = here?.id ?? null;
  /** A row of a list misses its path, or names one it may not. */
  const listsBlocked = Boolean(
    activeArea === "general" &&
    draft &&
    baseline &&
    (listDraftBlocks(
      baseline.unlocked_folder.devices,
      draft.unlocked_folder.devices,
      VAULT_UNLOCKED_LIST,
      hereId,
    ) ||
      listDraftBlocks(baseline.backup.devices, draft.backup.devices, VAULT_BACKUP_LIST, hereId)),
  );

  const saveDisabled =
    settingsSaveBlocked ||
    busy ||
    !areaDirty ||
    listsBlocked ||
    (activeArea === "general" && !vaultService.canPersistSettings) ||
    (changeScreen !== null && !changeScreen.canSubmit);

  /**
   * The footer's main button, and Return in a change screen's last field,
   * which shows what is still missing by closing the keyboard over it.
   */
  const primaryAction = () => {
    if (saveDisabled) Keyboard.dismiss();
    else if (saveConfirmOpen) handleConfirmSave();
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

  const footer = (
    <View style={styles.footerCol}>
      <View>
        {discardConfirmOpen ? (
          <Text style={typography.bodyMuted}>{t("modal.vault_settings.discard_confirm")}</Text>
        ) : saveConfirmOpen ? (
          <>
            <Text style={typography.bodyMuted}>{confirmCopy}</Text>
            {confirmRiskKey ? (
              <Text style={[typography.caption, { color: colors.onErrorContainer }]}>
                {t(confirmRiskKey)}
              </Text>
            ) : null}
          </>
        ) : busy && submitLimit.visible ? (
          <Text style={typography.bodyMuted} accessibilityLiveRegion="polite">
            {savingHere ? t("modal.vault_settings.saving") : t("modal.vault_settings.saving_other")}
          </Text>
        ) : saveFailure ? (
          <Text
            style={[typography.caption, { color: colors.onErrorContainer }]}
            accessibilityRole="alert"
          >
            {saveFailure}
          </Text>
        ) : null}
      </View>
      {discardConfirmOpen ? (
        <ModalFooterActions layout="confirm">
          <Button
            variant="danger"
            size="md"
            label={t("modal.vault_settings.discard_confirm_action")}
            disabled={busy}
            onPress={handleDiscardConfirmed}
          />
          <Button
            variant="ghost"
            size="md"
            label={t("modal.vault_settings.discard_keep_editing")}
            disabled={busy}
            onPress={dismissFooterConfirm}
          />
        </ModalFooterActions>
      ) : changeScreen && changeJobHere ? (
        <ModalFooterActions layout="confirm">
          <JobStopButton
            stoppingSince={changeJobHere.stoppingSince}
            stoppable={changeJobHere.progress?.stoppable ?? true}
            onStop={changeScreen.stop}
          />
        </ModalFooterActions>
      ) : (
        <ModalFooterActions layout="confirm">
          <Button
            size="md"
            // As an armed Stop: red, and it says what the next press does.
            variant={changeScreen && saveConfirmOpen ? "danger" : "primary"}
            label={saveLabel}
            onPress={primaryAction}
            disabled={saveDisabled}
            busy={busy}
          />
          {saveConfirmOpen ? (
            <Button
              size="md"
              variant="ghost"
              label={t("modal.vault_settings.save_cancel")}
              disabled={busy}
              onPress={dismissFooterConfirm}
            />
          ) : null}
        </ModalFooterActions>
      )}
    </View>
  );

  // While a change runs its progress takes the screen's place, as an export's
  // does; once it ends, the list closes the window.
  const changeProgress = changeJobHere ? (
    <View style={styles.section}>
      <JobProgressBar
        progress={changeJobHere.progress}
        startedAt={changeJobHere.startedAt}
        label={modalTitle}
        copy={jobStepCopy(changeJobHere.progress, "job.step.unlocking")}
        stages={changeScreen?.progressStages}
      />
      {activeArea === "kdf" && changeJobHere.progress?.step === "updating_key_copies" ? (
        <FieldHint>{t("vault.change_kdf.key_copies_running")}</FieldHint>
      ) : null}
    </View>
  ) : null;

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
      <View style={styles.body} {...dismissConfirmOnBodyTap}>
        {activeArea === "group" ? (
          <VaultSettingsGroupSection
            groups={groups}
            includeHidden={showHiddenVaults}
            selectedGroupId={selectedGroupId}
            newGroupName={newGroupName}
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
        ) : loadTimedOut ? (
          <View style={styles.center}>
            <Text
              style={[typography.body, { color: colors.onErrorContainer }]}
              accessibilityRole="alert"
            >
              {t("loading.timed_out")}
            </Text>
            <Button label={t("action.retry")} variant="primary" onPress={reload} />
          </View>
        ) : loadError && !draft ? (
          <View style={styles.center}>
            <Text
              style={[typography.body, { color: colors.onErrorContainer }]}
              accessibilityRole="alert"
            >
              {loadError}
            </Text>
            <Button label={t("action.retry")} variant="primary" onPress={reload} />
          </View>
        ) : loading && loadLimit.visible ? (
          <View style={styles.center}>
            <ActivityIndicator color={colors.accent} />
          </View>
        ) : draft ? (
          activeArea === "general" ? (
            <VaultSettingsForm
              draft={draft}
              patchDraft={patchDraft}
              displayNameLocked={displayNameLocked}
              displayNameProblem={displayNameProblem}
              otherBackups={otherBackups}
              unlockedLockedHint={
                unlockedLocked
                  ? t(requireVaultEditLockedI18nKey("unlocked_folder", editHold))
                  : null
              }
              unlockedConfirmLockedHint={
                unlockedConfirmLocked
                  ? t(requireVaultEditLockedI18nKey("unlocked_folder.confirm_changes", editHold))
                  : null
              }
              editHold={editHold}
              lists={{
                app: appSettings,
                saved: {
                  unlocked: (baseline ?? draft).unlocked_folder.devices,
                  backups: (baseline ?? draft).backup.devices,
                },
                here,
                vaultId,
              }}
              hiddenLocked={hiddenLocked}
            />
          ) : changeProgress ? (
            changeProgress
          ) : activeArea === "password" ? (
            <View style={styles.section}>
              {passwordScreen.mode === "finish" ? (
                <>
                  <Text style={typography.bodyMuted}>{t("vault.change_password.unfinished")}</Text>
                  <Text style={typography.bodyMuted}>{t("vault.change_password.finish_help")}</Text>
                  <FieldLabel disabled={finishBlocked}>
                    {t("vault.change_password.finish_password")}
                  </FieldLabel>
                  <PasswordInput
                    ref={finishPasswordRef}
                    value={passwordScreen.finishPassword}
                    disabled={finishBlocked}
                    invalid={Boolean(passwordScreen.passwordFieldError)}
                    onChangeText={passwordScreen.editFinishPassword}
                    onSubmitEditing={primaryAction}
                    returnKeyType="done"
                    autoCapitalize="none"
                    autoCorrect={false}
                  />
                  {passwordScreen.passwordFieldError ? (
                    <Text
                      style={[typography.caption, { color: colors.onErrorContainer }]}
                      accessibilityRole="alert"
                    >
                      {passwordScreen.passwordFieldError}
                    </Text>
                  ) : null}
                  {passwordScreen.formError ? (
                    <Text style={[typography.caption, { color: colors.onErrorContainer }]}>
                      {passwordScreen.formError}
                    </Text>
                  ) : null}
                </>
              ) : (
                <>
                  <FieldHint>{t("modal.vault_settings.change_password_help")}</FieldHint>
                  <Text style={[typography.bodyMuted, { color: colors.onErrorContainer }]}>
                    {t("warning.password_loss")}
                  </Text>
                  <FieldHint>{t("vault.change_password.stop_note")}</FieldHint>
                  <FieldHint>{t("vault.change_password.crash_note")}</FieldHint>
                  <FieldHint>{t("vault.change_password.unreadable_note")}</FieldHint>
                  <FieldHint>{t("warning.password_change_backups")}</FieldHint>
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
            </View>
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
          ) : null
        ) : (
          <ContentSkeleton label={t("modal.info.loading")} />
        )}
      </View>
    </Modal>
  );
  return (
    <FolderSessionDraft.Provider value={sessionDraft.drafts}>{modal}</FolderSessionDraft.Provider>
  );
}

const styles = StyleSheet.create({
  body: { gap: spacing.sm },
  section: { gap: spacing.md },
  center: {
    gap: spacing.md,
    alignItems: "center",
    paddingVertical: spacing.xl,
    minHeight: 160,
  },
  footerCol: { gap: spacing.sm },
});
