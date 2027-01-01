import {
  FolderSessionDraft,
  useFolderSessionDraft,
  useThemeChoice,
  type ThemeChoice,
} from "@upriv/shared/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, Modal } from "@/components/ui";
import { useTranslation } from "@/i18n";
import {
  VaultSettingsSection,
  useUnlockedFolderDriver,
  type UnlockedFolderDriver,
} from "@/components/settings";
import { desktopErrorI18nKey } from "@/lib/errorMessages";
import {
  hereDevice,
  useDeviceInfo,
  useOperationLimit,
  useDataFolderIntegrityClose,
} from "@upriv/shared/react";
import {
  useDeviceService,
  useFolderListService,
  useTooNew,
  useDataFolderService,
} from "@/platform/services";
import { useAppSettingsContext } from "./AppSettingsContext";
import {
  APP_BACKUP_LIST,
  APP_SETTINGS_SECTIONS,
  APP_UNLOCKED_LIST,
  appFolderLists,
  appListChanges,
  fixedBackupFolders,
  appSettingsEqual,
  appUnlockedFixedFolders,
  catalogTranslator,
  holdsTooNew,
  encryptedFolderUnchosen,
  listDraftBlocks,
  listsSavedNotice,
  loadLocale,
  shouldBumpDataFolderEpoch,
  normalizeAppSettings,
  dataFolderGoneRpcError,
  type AppSettings,
  type AppSettingsSectionId,
  type HereDevice,
} from "@upriv/shared";
import {
  AppSettingsBackupsSection,
  AppSettingsGeneralSection,
  AppSettingsThemesSection,
  AppSettingsGroupDragSection,
  AppSettingsHiddenVaultsSection,
  AppSettingsLanguageSection,
  AppSettingsLoggingSection,
  AppSettingsPasswordsSection,
  AppSettingsUnlockedFoldersSection,
  AppSettingsVaultListSection,
} from "./appSettingsForm";

interface AppSettingsModalProps {
  open: boolean;
  onClose: () => void;
  /** Report unsaved draft so the list shell can refuse opening Data folder. */
  onDirtyChange?: (dirty: boolean) => void;
  /** A vault is open: this device's unlocked folders keep their rows and choice. */
  hasOpenVault?: boolean;
  /** List toast: what a save did, and why one failed after this window closed. */
  onNotice: (message: string, durationMs?: number) => void;
  /** A vault's display name, by id, for the save's toasts. */
  vaultName?: (vaultId: string) => string;
}

/** A save in flight, or one that failed, shown again when the window reopens. */
type PendingAppSave = {
  settings: AppSettings;
  showHidden: boolean;
  /** `null` while it runs; the error line once it failed. */
  failure: string | null;
};

/**
 * App settings for the **active** data folder (language, general UI, vault list, groups, logging, hidden vaults).
 * Creating groups lives in `VaultGroupsModal` (gear menu). Data folder is `DataFolderModal`.
 */
export function AppSettingsModal({
  open,
  onClose,
  onDirtyChange,
  hasOpenVault = false,
  onNotice,
  vaultName = (vaultId) => vaultId,
}: AppSettingsModalProps) {
  const { t } = useTranslation();
  const openRef = useRef(open);
  openRef.current = open;
  const dataFolderService = useDataFolderService();
  const deviceInfo = useDeviceInfo(useDeviceService());
  const here = hereDevice(deviceInfo);
  const driver = useUnlockedFolderDriver(open, deviceInfo);
  const settingsTooNew = holdsTooNew(useTooNew(), "app_settings");
  const {
    settings,
    replaceSettings,
    showHiddenVaultsSession,
    setShowHiddenVaultsSession,
    settingsOnDisk,
    reportDataFolderIntegrityFailure,
    getSettingsSnapshot,
  } = useAppSettingsContext();

  const [draft, setDraft] = useState<AppSettings | null>(null);
  const [draftShowHiddenVaultsSession, setDraftShowHiddenVaultsSession] = useState(false);
  const [saveConfirmOpen, setSaveConfirmOpen] = useState(false);
  const [discardConfirmOpen, setDiscardConfirmOpen] = useState(false);
  const [saveBusy, setSaveBusy] = useState(false);
  const [resolvedRootPath, setResolvedRootPath] = useState<string | null>(null);
  const [resolveFailure, setResolveFailure] = useState<unknown>(null);
  /**
   * The settings as the window opened. A save sends the lists' change from
   * here, so a switch core made meanwhile stays.
   */
  const [baseline, setBaseline] = useState<AppSettings | null>(null);
  const openedSessionRef = useRef(false);
  const commitSaveLock = useRef(false);
  /** Bumped only when a save runs past `OPERATION_LIMIT_MS`; closing never drops a result. */
  const saveBusyGen = useRef(0);
  const saveLimit = useOperationLimit(saveBusy);
  const [pendingSave, setPendingSave] = useState<PendingAppSave | null>(null);
  const pendingSaveRef = useRef(pendingSave);
  pendingSaveRef.current = pendingSave;

  const formSettings = draft ?? settings;
  const listBase = baseline ?? settings;
  const hereId = here?.id ?? null;
  const sessionDraft = useFolderSessionDraft({
    service: useFolderListService(),
    open,
    vault: null,
    hereId,
    saved: appFolderLists(listBase),
    draft: appFolderLists(formSettings),
    onEdit: () => {
      setSaveConfirmOpen(false);
      setDiscardConfirmOpen(false);
    },
  });
  const settingsDirty = useMemo(
    () =>
      Boolean(draft && !appSettingsEqual(draft, listBase)) ||
      draftShowHiddenVaultsSession !== showHiddenVaultsSession,
    [draft, draftShowHiddenVaultsSession, listBase, showHiddenVaultsSession],
  );
  const isDirty = settingsDirty || sessionDraft.dirty;

  useEffect(() => {
    onDirtyChange?.(open && isDirty);
    return () => onDirtyChange?.(false);
  }, [isDirty, onDirtyChange, open]);

  useEffect(() => {
    if (!open) return;
    if (openedSessionRef.current) return;
    openedSessionRef.current = true;
    // A save still running, or one that failed, shows its values again.
    const pending = pendingSaveRef.current;
    setBaseline(settings);
    setDraft(pending?.settings ?? settings);
    setDraftShowHiddenVaultsSession(pending?.showHidden ?? showHiddenVaultsSession);
  }, [open, settings, showHiddenVaultsSession]);

  useEffect(() => {
    if (!open) {
      setResolvedRootPath(null);
      setResolveFailure(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const resolved = await dataFolderService.resolve({
          initialSettings: { locale: getSettingsSnapshot().ui.locale },
        });
        if (cancelled) return;
        setResolveFailure(null);
        if (resolved.status === "found") {
          setResolvedRootPath(resolved.rootPath);
        } else {
          setResolvedRootPath(null);
          setResolveFailure(dataFolderGoneRpcError());
        }
      } catch (error) {
        if (!cancelled) {
          setResolvedRootPath(null);
          setResolveFailure(error);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [getSettingsSnapshot, open, dataFolderService]);

  useEffect(() => {
    if (!open) {
      // A save in flight keeps running; its outcome comes back as a list toast.
      openedSessionRef.current = false;
      setDraft(null);
      setBaseline(null);
      setDraftShowHiddenVaultsSession(showHiddenVaultsSession);
      setSaveConfirmOpen(false);
      setDiscardConfirmOpen(false);
    }
  }, [open, showHiddenVaultsSession]);

  useEffect(() => {
    if (!isDirty) {
      setSaveConfirmOpen(false);
    }
  }, [isDirty]);

  useEffect(() => {
    if (!saveLimit.timedOut || !saveBusy) return;
    saveBusyGen.current += 1;
    commitSaveLock.current = false;
    setSaveBusy(false);
    const failure = t("error.operation_timed_out");
    setPendingSave((current) => (current ? { ...current, failure } : current));
    if (!openRef.current) onNotice(failure);
  }, [saveLimit.timedOut, saveBusy, onNotice, t]);

  /** An edit: why the last save failed no longer fits what the window shows. */
  const clearSaveFailure = useCallback(() => {
    setPendingSave((current) => (current && current.failure !== null ? null : current));
  }, []);

  const dismissFooterConfirm = useCallback(() => {
    setDiscardConfirmOpen(false);
    setSaveConfirmOpen(false);
  }, []);

  const patchDraft = useCallback(
    <S extends keyof AppSettings>(section: S, patch: Partial<AppSettings[S]>) => {
      setDiscardConfirmOpen(false);
      setSaveConfirmOpen(false);
      clearSaveFailure();
      setDraft((current) =>
        current
          ? {
              ...current,
              [section]: { ...current[section], ...patch },
            }
          : current,
      );
    },
    [clearSaveFailure],
  );

  const themeChoice = useThemeChoice((draft ?? settings).ui.theme, (patch) =>
    patchDraft("ui", patch),
  );

  const setDraftHiddenSession = useCallback(
    (value: boolean) => {
      setDiscardConfirmOpen(false);
      setSaveConfirmOpen(false);
      clearSaveFailure();
      setDraftShowHiddenVaultsSession(value);
    },
    [clearSaveFailure],
  );

  const handleClose = () => {
    setSaveConfirmOpen(false);
    setDiscardConfirmOpen(false);
    onClose();
  };

  useDataFolderIntegrityClose(open, resolveFailure, reportDataFolderIntegrityFailure, handleClose);

  // Mid-session root loss: Gate reopens Setup — do not leave settings on top.
  // Only close on true→false (had on-disk this session). A first run or a failed first load
  // keep `settingsOnDisk === false` and must not auto-dismiss an open modal.
  const hadOnDiskRef = useRef(false);
  useEffect(() => {
    if (settingsOnDisk) hadOnDiskRef.current = true;
  }, [settingsOnDisk]);

  useEffect(() => {
    if (!open || settingsOnDisk || !hadOnDiskRef.current) return;
    saveBusyGen.current += 1;
    commitSaveLock.current = false;
    setDraft(null);
    setSaveBusy(false);
    setSaveConfirmOpen(false);
    setDiscardConfirmOpen(false);
    onClose();
  }, [open, settingsOnDisk, onClose]);

  const requestClose = () => {
    // Values already being saved are not unsaved.
    if (saveBusy) {
      handleClose();
      return;
    }
    if (discardConfirmOpen || saveConfirmOpen) {
      dismissFooterConfirm();
      return;
    }
    if (isDirty) {
      setDiscardConfirmOpen(true);
      return;
    }
    handleClose();
  };

  const handleDiscardAndClose = () => {
    setDraft(settings);
    setDraftShowHiddenVaultsSession(showHiddenVaultsSession);
    clearSaveFailure();
    handleClose();
  };

  // Save waits only when this draft leaves encrypted vaults with no folder here, so
  // a switch another device turned on never holds an unrelated save.
  const unlockedUnchosen =
    encryptedFolderUnchosen(formSettings.unlocked_folders, null, here) &&
    !encryptedFolderUnchosen(listBase.unlocked_folders, null, here);
  const listsBlocked =
    (driver.pending &&
      formSettings.unlocked_folders.when_encrypted &&
      !listBase.unlocked_folders.when_encrypted) ||
    unlockedUnchosen ||
    // The same rows the list marks: a row may not repeat Beside the data folder.
    listDraftBlocks(
      listBase.unlocked_folders.devices,
      formSettings.unlocked_folders.devices,
      APP_UNLOCKED_LIST,
      hereId,
      here ? appUnlockedFixedFolders(here.system, resolvedRootPath) : [],
    ) ||
    // A row may not repeat the data folder nor its upriv-backups.
    listDraftBlocks(
      listBase.backup_folders.devices,
      formSettings.backup_folders.devices,
      APP_BACKUP_LIST,
      hereId,
      here ? fixedBackupFolders(here.system, resolvedRootPath) : [],
    );

  const handleSaveClick = () => {
    if (!isDirty || saveBusy || listsBlocked) return;
    dismissFooterConfirm();
    setSaveConfirmOpen(true);
  };

  const commitSave = () => {
    if (!isDirty || saveBusy || listsBlocked) return;
    if (commitSaveLock.current) return;
    const generation = ++saveBusyGen.current;
    commitSaveLock.current = true;
    const normalized = normalizeAppSettings(draft ?? settings);
    // This device's unlocked folders keep their rows while a vault is open (`no_open_session`).
    const lists = appListChanges(listBase, normalized, hereId, { unlockedHere: hasOpenVault });
    const showHidden = draftShowHiddenVaultsSession;
    dismissFooterConfirm();
    setSaveBusy(true);
    setPendingSave({ settings: normalized, showHidden, failure: null });
    let failure: string | null = null;
    let left: string | null = null;
    void (async () => {
      try {
        // What the save did reads in the language it leaves the app in.
        const inSaved = catalogTranslator(await loadLocale(normalized.ui.locale));
        if (!appSettingsEqual(normalized, listBase)) {
          const saved = await replaceSettings(normalized, { lists });
          left = listsSavedNotice(saved, inSaved, vaultName);
          if (generation !== saveBusyGen.current) {
            if (left) onNotice(left);
            return;
          }
        }
        if (generation !== saveBusyGen.current) return;
        await sessionDraft.commit(null);
        if (generation !== saveBusyGen.current) return;
        setShowHiddenVaultsSession(showHidden);
        const done = inSaved("modal.app_settings.saved_closed");
        if (left) onNotice(`${done} ${left}`, 8000);
        else onNotice(done);
        if (openRef.current) onClose();
      } catch (error) {
        if (generation !== saveBusyGen.current) return;
        if (shouldBumpDataFolderEpoch(error)) {
          // Context already toasted + bumped Gate epoch; dismiss so the Gate's list is usable.
          setDraft(settings);
          if (openRef.current) handleClose();
          return;
        }
        failure = t(desktopErrorI18nKey(error, "error.settings_save_failed"));
        if (!openRef.current) onNotice(failure);
      } finally {
        if (generation === saveBusyGen.current) {
          commitSaveLock.current = false;
          setSaveBusy(false);
          setPendingSave(failure ? { settings: normalized, showHidden, failure } : null);
        }
      }
    })();
  };

  const saveBlocked = !isDirty || saveBusy || saveConfirmOpen || listsBlocked;

  if (!open || !formSettings) return null;

  const footerStatus = discardConfirmOpen ? (
    <p className="text-on-surface-variant">{t("modal.vault_settings.discard_confirm")}</p>
  ) : saveConfirmOpen ? (
    <p className="text-on-surface-variant">{t("modal.app_settings.save_confirm")}</p>
  ) : saveBusy && saveLimit.visible ? (
    <p className="text-on-surface-variant" role="status">
      {t("modal.vault_settings.saving")}
    </p>
  ) : pendingSave?.failure ? (
    <p className="text-on-error-container" role="alert">
      {pendingSave.failure}
    </p>
  ) : null;
  const showFooterStatus = Boolean(footerStatus);

  const footer = (
    <div className={showFooterStatus ? "flex flex-col gap-3" : undefined}>
      {showFooterStatus ? (
        <div className="text-sm" aria-live="polite">
          {footerStatus}
        </div>
      ) : null}
      <div className="flex flex-col gap-2 sm:flex-row-reverse sm:flex-wrap sm:justify-start [&_button]:w-full sm:[&_button]:w-auto">
        {discardConfirmOpen ? (
          <>
            <Button variant="danger" size="md" onClick={handleDiscardAndClose}>
              {t("modal.vault_settings.discard_confirm_action")}
            </Button>
            <Button variant="ghost" size="md" onClick={dismissFooterConfirm}>
              {t("modal.vault_settings.discard_keep_editing")}
            </Button>
          </>
        ) : (
          <>
            <Button
              variant="primary"
              size="md"
              disabled={saveConfirmOpen ? saveBusy : saveBlocked}
              onClick={saveConfirmOpen ? commitSave : handleSaveClick}
            >
              {saveConfirmOpen
                ? t("modal.vault_settings.save_confirm_action")
                : t("modal.vault_settings.save")}
            </Button>
            {saveConfirmOpen ? (
              <Button variant="ghost" size="md" disabled={saveBusy} onClick={dismissFooterConfirm}>
                {t("modal.vault_settings.save_cancel")}
              </Button>
            ) : null}
          </>
        )}
      </div>
    </div>
  );

  const modal = (
    <Modal
      open={open}
      title={t("modal.app_settings.title")}
      titleIcon="settings"
      onClose={requestClose}
      panelClassName="max-w-3xl"
      footer={settingsTooNew ? undefined : footer}
    >
      {settingsTooNew ? (
        <p
          className="mb-3 rounded-xl border border-error-container/40 bg-error-container/10 px-4 py-3 text-sm text-on-surface"
          role="status"
        >
          {t("modal.app_settings.too_new")}
        </p>
      ) : null}
      <div
        className="space-y-1.5 sm:space-y-2"
        onPointerDown={() => {
          if (discardConfirmOpen || saveConfirmOpen) {
            dismissFooterConfirm();
          }
        }}
      >
        {APP_SETTINGS_SECTIONS.map((sectionId) => (
          <VaultSettingsSection
            key={sectionId}
            title={t(`modal.app_settings.section.${sectionId}`)}
          >
            {/* A newer Upriv's app_settings.toml: every field shows its default and none changes. */}
            <fieldset disabled={settingsTooNew} className="min-w-0">
              {renderAppSettingsSection(sectionId, formSettings, patchDraft, {
                themeChoice,
                showHiddenVaultsSession: draftShowHiddenVaultsSession,
                onShowHiddenVaultsSessionChange: setDraftHiddenSession,
                driver,
                saved: listBase,
                here,
                dataFolderPath: resolvedRootPath,
                unlockedLockedHint: hasOpenVault
                  ? t("modal.app_settings.field.unlocked_folders.locked")
                  : null,
              })}
            </fieldset>
          </VaultSettingsSection>
        ))}
      </div>
    </Modal>
  );
  return (
    <FolderSessionDraft.Provider value={sessionDraft.drafts}>{modal}</FolderSessionDraft.Provider>
  );
}

interface SectionContext {
  themeChoice: ThemeChoice;
  showHiddenVaultsSession: boolean;
  onShowHiddenVaultsSessionChange: (value: boolean) => void;
  /** The settings the lists' change is sent from. */
  driver: UnlockedFolderDriver;
  saved: AppSettings;
  here: HereDevice | null;
  dataFolderPath: string | null;
  unlockedLockedHint: string | null;
}

function renderAppSettingsSection(
  sectionId: AppSettingsSectionId,
  draft: AppSettings,
  patchDraft: <S extends keyof AppSettings>(section: S, patch: Partial<AppSettings[S]>) => void,
  context: SectionContext,
) {
  switch (sectionId) {
    case "language":
      return (
        <AppSettingsLanguageSection
          settings={draft.ui}
          onChange={(patch) => patchDraft("ui", patch)}
        />
      );
    case "themes":
      return <AppSettingsThemesSection theme={draft.ui.theme} choice={context.themeChoice} />;
    case "general":
      return (
        <AppSettingsGeneralSection
          settings={draft.ui}
          onChange={(patch) => patchDraft("ui", patch)}
        />
      );
    case "passwords":
      return (
        <AppSettingsPasswordsSection
          settings={draft.passwords}
          onChange={(patch) => patchDraft("passwords", patch)}
        />
      );
    case "unlocked_folders":
      return (
        <AppSettingsUnlockedFoldersSection
          driver={context.driver}
          settings={draft.unlocked_folders}
          saved={context.saved.unlocked_folders}
          here={context.here}
          dataFolderPath={context.dataFolderPath}
          lockedHint={context.unlockedLockedHint}
          onChange={(patch) => patchDraft("unlocked_folders", patch)}
        />
      );
    case "backup_folders":
      return (
        <AppSettingsBackupsSection
          settings={draft.backup_folders}
          saved={context.saved.backup_folders}
          here={context.here}
          dataFolderPath={context.dataFolderPath}
          onChange={(patch) => patchDraft("backup_folders", patch)}
        />
      );
    case "vault_list":
      return (
        <AppSettingsVaultListSection
          settings={draft.ui}
          onChange={(patch) => patchDraft("ui", patch)}
        />
      );
    case "groups":
      return (
        <AppSettingsGroupDragSection
          settings={draft.ui}
          onChange={(patch) => patchDraft("ui", patch)}
        />
      );
    case "logging":
      return (
        <AppSettingsLoggingSection
          settings={draft.logging}
          onChange={(patch) => patchDraft("logging", patch)}
        />
      );
    case "hidden_vaults":
      return (
        <AppSettingsHiddenVaultsSection
          alwaysShowHiddenVaults={draft.ui.always_show_hidden_vaults}
          onAlwaysShowHiddenVaultsChange={(always_show_hidden_vaults) =>
            patchDraft("ui", { always_show_hidden_vaults })
          }
          showHiddenVaultsSession={context.showHiddenVaultsSession}
          onShowHiddenVaultsSessionChange={context.onShowHiddenVaultsSessionChange}
        />
      );
    default:
      return null;
  }
}
