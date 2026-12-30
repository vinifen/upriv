import { FolderSessionDraft, useFolderSessionDraft, useThemeChoice } from "@upriv/shared/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, StyleSheet, Text, View } from "react-native";
import {
  APP_BACKUP_LIST,
  APP_SETTINGS_ERROR_I18N_KEYS,
  APP_SETTINGS_SECTIONS,
  APP_UNLOCKED_LIST,
  GENERATED_PASSWORD_LENGTH_MAX,
  GENERATED_PASSWORD_LENGTH_MIN,
  LOG_ENTRIES_PER_FILE,
  LOG_KEEP_LAST_ENTRY_OPTIONS,
  LOG_KEEP_LAST_UNLIMITED,
  LOG_LEVEL_PRESETS,
  MAIN_THEMES,
  OTHER_THEMES,
  PASSWORD_CLIPBOARD_CLEAR_SECONDS_MAX,
  PASSWORD_CLIPBOARD_CLEAR_SECONDS_MIN,
  SUPPORTED_LOCALES,
  appListChanges,
  appSettingsEqual,
  catalogTranslator,
  generatedPasswordEntropyBits,
  holdsTooNew,
  isRpcError,
  listDraftBlocks,
  listsSavedNotice,
  shouldBumpDataFolderEpoch,
  logFileCountForKeepLast,
  normalizeAppSettings,
  dataFolderGoneRpcError,
  themeSwatches,
  type AppSettingsConfig,
  type LocaleId,
  type UiTheme,
} from "@upriv/shared";
import { useAppSettingsContext } from "./AppSettingsContext";
import { useTranslation, type I18nKey } from "@/i18n";
import { loadMobileLocaleSync } from "@/i18n/loadMobileLocale";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";
import { Button, Modal, ModalFooterActions, Select, type SelectOption } from "@/components/ui";
import { useTapNotPan } from "@/components/ui/ScrimDismiss";
import {
  AppBackupsSection,
  AppUnlockedFoldersSection,
  FieldHint,
  FieldLabel,
  IntegerInput,
  PolicyRadioOption,
  SettingsAccordionSection,
  SwitchRow,
} from "@/components/settings";
import { mobileErrorI18nKey } from "@/lib/errorMessages";
import {
  hereDevice,
  useDeviceInfo,
  useOperationLimit,
  useDataFolderIntegrityClose,
} from "@upriv/shared/react";
import { useDeviceService, useTooNew, useDataFolderService } from "@/platform/services";

interface AppSettingsModalProps {
  open: boolean;
  onClose: () => void;
  /** Report unsaved draft so the list shell can refuse opening Data folder / Groups. */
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
  config: AppSettingsConfig;
  showHidden: boolean;
  /** `null` while it runs; the error line once it failed. */
  failure: string | null;
};

/**
 * System settings — draft + Save parity with desktop `AppSettingsModal`.
 * Creating groups lives in `VaultGroupsModal` (⋯ menu). Data folder stays in its own modal.
 */
export function AppSettingsModal({
  open,
  onClose,
  onDirtyChange,
  hasOpenVault = false,
  onNotice,
  vaultName = (vaultId) => vaultId,
}: AppSettingsModalProps) {
  const { t, locale } = useTranslation();
  const { colors, typography } = useTheme();
  const openRef = useRef(open);
  openRef.current = open;
  const dataFolderService = useDataFolderService();
  const here = hereDevice(useDeviceInfo(useDeviceService()));
  const settingsTooNew = holdsTooNew(useTooNew(), "settings");
  const {
    settings,
    replaceSettings,
    showHiddenVaultsSession,
    setShowHiddenVaultsSession,
    settingsOnDisk,
    reportDataFolderIntegrityFailure,
    getSettingsSnapshot,
  } = useAppSettingsContext();

  const [draft, setDraft] = useState<AppSettingsConfig | null>(null);
  const [draftShowHiddenVaultsSession, setDraftShowHiddenVaultsSession] = useState(false);
  const [saveConfirmOpen, setSaveConfirmOpen] = useState(false);
  const [discardConfirmOpen, setDiscardConfirmOpen] = useState(false);
  const [saveBusy, setSaveBusy] = useState(false);
  const [resolveFailure, setResolveFailure] = useState<unknown>(null);
  /**
   * The settings as the window opened. A save sends the lists' change from
   * here, so a switch core made meanwhile stays.
   */
  const [baseline, setBaseline] = useState<AppSettingsConfig | null>(null);
  const openedSessionRef = useRef(false);
  const commitSaveLock = useRef(false);
  /** Bumped only when a save runs past `OPERATION_LIMIT_MS`; closing never drops a result. */
  const saveBusyGen = useRef(0);
  const saveLimit = useOperationLimit(saveBusy);
  const [pendingSave, setPendingSave] = useState<PendingAppSave | null>(null);
  const pendingSaveRef = useRef(pendingSave);
  pendingSaveRef.current = pendingSave;

  const sessionDraft = useFolderSessionDraft(open ? "app" : null, () => {
    setSaveConfirmOpen(false);
    setDiscardConfirmOpen(false);
  });
  const settingsDirty = useMemo(
    () =>
      Boolean(draft && !appSettingsEqual(draft, baseline ?? settings)) ||
      draftShowHiddenVaultsSession !== showHiddenVaultsSession,
    [baseline, draft, draftShowHiddenVaultsSession, settings, showHiddenVaultsSession],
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
    setDraft(pending?.config ?? settings);
    setDraftShowHiddenVaultsSession(pending?.showHidden ?? showHiddenVaultsSession);
  }, [open, settings, showHiddenVaultsSession]);

  // `[app]` is core's: keep the draft on the live value.
  useEffect(() => {
    if (!open) return;
    setDraft((current) => {
      if (!current) return current;
      if (current.app.last_opened_vault === settings.app.last_opened_vault) return current;
      return { ...current, app: { ...settings.app } };
    });
  }, [open, settings.app]);

  useEffect(() => {
    if (!open) {
      setResolveFailure(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const resolved = await dataFolderService.resolve({
          bootstrap: { locale: getSettingsSnapshot().ui.locale },
        });
        if (cancelled) return;
        setResolveFailure(resolved.status === "found" ? null : dataFolderGoneRpcError());
      } catch (error) {
        if (!cancelled) setResolveFailure(error);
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
    if (!isDirty) setSaveConfirmOpen(false);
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
  const dismissConfirmOnBodyTap = useTapNotPan(
    dismissFooterConfirm,
    discardConfirmOpen || saveConfirmOpen,
  );

  const patchDraft = useCallback(
    <S extends keyof AppSettingsConfig>(section: S, patch: Partial<AppSettingsConfig[S]>) => {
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

  const formConfig = draft ?? settings;
  const listBase = baseline ?? settings;
  const hereId = here?.id ?? null;
  const listsBlocked =
    listDraftBlocks(
      listBase.unlocked_folders.devices,
      formConfig.unlocked_folders.devices,
      APP_UNLOCKED_LIST,
      hereId,
    ) ||
    listDraftBlocks(listBase.backups.devices, formConfig.backups.devices, APP_BACKUP_LIST, hereId);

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
    const normalized = normalizeAppSettings({ ...(draft ?? settings), app: { ...settings.app } });
    // This device's unlocked folders keep their rows while a vault is open (`no_open_session`).
    const lists = appListChanges(listBase, normalized, hereId, { unlockedHere: hasOpenVault });
    const showHidden = draftShowHiddenVaultsSession;
    // What the save did reads in the language it leaves the app in.
    const inSaved = catalogTranslator(loadMobileLocaleSync(normalized.ui.locale));
    dismissFooterConfirm();
    setSaveBusy(true);
    setPendingSave({ config: normalized, showHidden, failure: null });
    let failure: string | null = null;
    let left: string | null = null;
    void (async () => {
      try {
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
        if (openRef.current) onClose();
        const done = inSaved("modal.app_settings.saved_closed");
        if (left) onNotice(`${done} ${left}`, 8000);
        else onNotice(done);
      } catch (error) {
        if (generation !== saveBusyGen.current) return;
        if (shouldBumpDataFolderEpoch(error)) {
          // Context already toasted + bumped Gate epoch; dismiss so the Gate's list is usable.
          setDraft(settings);
          if (openRef.current) handleClose();
          return;
        }
        const fallback =
          isRpcError(error) && error.code === "invalid_request"
            ? APP_SETTINGS_ERROR_I18N_KEYS.INVALID_REQUEST
            : APP_SETTINGS_ERROR_I18N_KEYS.SAVE_FAILED;
        failure = t(mobileErrorI18nKey(error, fallback));
        if (!openRef.current) onNotice(failure);
      } finally {
        if (generation === saveBusyGen.current) {
          commitSaveLock.current = false;
          setSaveBusy(false);
          setPendingSave(failure ? { config: normalized, showHidden, failure } : null);
        }
      }
    })();
  };

  const saveBlocked = !isDirty || saveBusy || saveConfirmOpen || listsBlocked;

  if (!open || !formConfig) return null;

  const footerStatus = discardConfirmOpen ? (
    <Text style={typography.bodyMuted}>{t("modal.settings.discard_confirm")}</Text>
  ) : saveConfirmOpen ? (
    <Text style={typography.bodyMuted}>{t("modal.app_settings.save_confirm")}</Text>
  ) : saveBusy && saveLimit.visible ? (
    <Text style={typography.bodyMuted}>{t("modal.settings.saving")}</Text>
  ) : pendingSave?.failure ? (
    <Text
      style={[typography.caption, { color: colors.onErrorContainer }]}
      accessibilityRole="alert"
    >
      {pendingSave.failure}
    </Text>
  ) : null;
  const showFooterStatus = Boolean(footerStatus);

  const footer = (
    <View style={showFooterStatus ? styles.footerCol : undefined}>
      {showFooterStatus ? <View accessibilityLiveRegion="polite">{footerStatus}</View> : null}
      {discardConfirmOpen ? (
        <ModalFooterActions layout="confirm">
          <Button
            variant="danger"
            label={t("modal.settings.discard_confirm_action")}
            onPress={handleDiscardAndClose}
          />
          <Button
            variant="ghost"
            label={t("modal.settings.discard_keep_editing")}
            onPress={dismissFooterConfirm}
          />
        </ModalFooterActions>
      ) : (
        <ModalFooterActions layout="confirm">
          <Button
            variant="primary"
            label={
              saveConfirmOpen ? t("modal.settings.save_confirm_action") : t("modal.settings.save")
            }
            disabled={saveConfirmOpen ? saveBusy : saveBlocked}
            onPress={saveConfirmOpen ? commitSave : handleSaveClick}
          />
          {saveConfirmOpen ? (
            <Button
              variant="ghost"
              label={t("modal.settings.save_cancel")}
              disabled={saveBusy}
              onPress={dismissFooterConfirm}
            />
          ) : null}
        </ModalFooterActions>
      )}
    </View>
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
      <View style={styles.content} {...dismissConfirmOnBodyTap}>
        {settingsTooNew ? (
          <Text accessibilityRole="alert" style={[typography.caption, { color: colors.onSurface }]}>
            {t("modal.app_settings.too_new")}
          </Text>
        ) : null}
        {APP_SETTINGS_SECTIONS.map((sectionId) => (
          <SettingsAccordionSection
            key={sectionId}
            title={t(`modal.app_settings.section.${sectionId}`)}
            readOnly={settingsTooNew}
          >
            {sectionId === "language" ? (
              <LanguageFields
                config={formConfig.ui}
                onChange={(patch) => patchDraft("ui", patch)}
              />
            ) : null}
            {sectionId === "themes" ? (
              <ThemesFields config={formConfig.ui} onChange={(patch) => patchDraft("ui", patch)} />
            ) : null}
            {sectionId === "general" ? (
              <GeneralFields config={formConfig.ui} onChange={(patch) => patchDraft("ui", patch)} />
            ) : null}
            {sectionId === "passwords" ? (
              <PasswordsFields
                config={formConfig.passwords}
                onChange={(patch) => patchDraft("passwords", patch)}
              />
            ) : null}
            {sectionId === "unlocked_folders" ? (
              <AppUnlockedFoldersSection
                config={formConfig.unlocked_folders}
                saved={listBase.unlocked_folders}
                here={here}
                lockedHint={
                  hasOpenVault ? t("modal.app_settings.field.unlocked_folders.locked") : null
                }
                onChange={(patch) => patchDraft("unlocked_folders", patch)}
              />
            ) : null}
            {sectionId === "backups" ? (
              <AppBackupsSection
                config={formConfig.backups}
                saved={listBase.backups}
                here={here}
                onChange={(patch) => patchDraft("backups", patch)}
              />
            ) : null}
            {sectionId === "vault_list" ? (
              <VaultListFields
                config={formConfig.ui}
                onChange={(patch) => patchDraft("ui", patch)}
              />
            ) : null}
            {sectionId === "groups" ? (
              <GroupsPrefsFields
                config={formConfig.ui}
                onChange={(patch) => patchDraft("ui", patch)}
              />
            ) : null}
            {sectionId === "logging" ? (
              <LoggingFields
                config={formConfig.logging}
                locale={locale}
                onChange={(patch) => patchDraft("logging", patch)}
              />
            ) : null}
            {sectionId === "hidden_vaults" ? (
              <HiddenVaultsFields
                alwaysShowHiddenVaults={formConfig.ui.always_show_hidden_vaults}
                onAlwaysShowHiddenVaultsChange={(always_show_hidden_vaults) =>
                  patchDraft("ui", { always_show_hidden_vaults })
                }
                showHiddenVaultsSession={draftShowHiddenVaultsSession}
                onShowHiddenVaultsSessionChange={setDraftHiddenSession}
              />
            ) : null}
          </SettingsAccordionSection>
        ))}
      </View>
    </Modal>
  );
  return <FolderSessionDraft.Provider value={sessionDraft}>{modal}</FolderSessionDraft.Provider>;
}

function LanguageFields({
  config,
  onChange,
}: {
  config: AppSettingsConfig["ui"];
  onChange: (patch: Partial<AppSettingsConfig["ui"]>) => void;
}) {
  const { t } = useTranslation();
  return (
    <View style={styles.fields}>
      <FieldHint>{t("modal.app_settings.section.language_intro")}</FieldHint>

      <View
        style={styles.optionsCol}
        accessibilityRole="radiogroup"
        accessibilityLabel={t("modal.app_settings.section.language")}
      >
        {SUPPORTED_LOCALES.map((loc) => (
          <PolicyRadioOption
            key={loc}
            value={loc}
            checked={config.locale === loc}
            title={t(`modal.app_settings.option.locale.${loc}`)}
            description={t(`modal.app_settings.option.locale.${loc}_desc` as I18nKey)}
            badge={loc === "en" ? "default" : undefined}
            onSelect={() => onChange({ locale: loc as LocaleId })}
          />
        ))}
      </View>
    </View>
  );
}

function ThemePreview({ theme }: { theme: UiTheme }) {
  const { colors } = useTheme();
  return (
    <View
      style={{
        flexDirection: "row",
        borderRadius: 9,
        overflow: "hidden",
        borderWidth: 1,
        borderColor: colors.outlineVariant,
      }}
    >
      {themeSwatches(theme).map((backgroundColor) => (
        <View key={backgroundColor} style={{ width: 16, height: 16, backgroundColor }} />
      ))}
    </View>
  );
}

function ThemesFields({
  config,
  onChange,
}: {
  config: AppSettingsConfig["ui"];
  onChange: (patch: Partial<AppSettingsConfig["ui"]>) => void;
}) {
  const { t } = useTranslation();
  const { other, otherChecked, choose } = useThemeChoice(config.theme, onChange);
  const otherLabel = t("modal.app_settings.option.theme.other");
  const options = OTHER_THEMES.map((theme) => ({
    value: theme,
    label: t(`modal.app_settings.option.theme.${theme}`),
    icon: <ThemePreview theme={theme} />,
  }));
  return (
    <View style={styles.fields}>
      <FieldGroup
        label={t("modal.app_settings.field.theme")}
        hint={t("modal.app_settings.field.theme_help")}
      >
        <View
          style={styles.optionsCol}
          accessibilityRole="radiogroup"
          accessibilityLabel={t("modal.app_settings.field.theme")}
        >
          {MAIN_THEMES.map((theme) => (
            <PolicyRadioOption
              key={theme}
              value={theme}
              checked={config.theme === theme}
              icon={<ThemePreview theme={theme} />}
              title={t(`modal.app_settings.option.theme.${theme}`)}
              description={t(`modal.app_settings.option.theme.${theme}_desc` as I18nKey)}
              badge={theme === "dark" ? "default" : undefined}
              onSelect={() => choose(theme)}
            />
          ))}
          <PolicyRadioOption
            value="other"
            checked={otherChecked}
            title={otherLabel}
            onSelect={() => choose(other)}
            footer={
              <Select
                accessibilityLabel={otherLabel}
                value={other}
                options={options}
                onChange={choose}
                disabled={!otherChecked}
              />
            }
          />
        </View>
      </FieldGroup>
    </View>
  );
}

function GeneralFields({
  config,
  onChange,
}: {
  config: AppSettingsConfig["ui"];
  onChange: (patch: Partial<AppSettingsConfig["ui"]>) => void;
}) {
  const { t } = useTranslation();
  return (
    <View style={styles.fields}>
      <FieldHint>{t("modal.app_settings.section.general_intro")}</FieldHint>

      <SwitchRow
        label={t("modal.app_settings.field.vault_list_show_header_more_button")}
        value={config.vault_list_show_header_more_button}
        onValueChange={(vault_list_show_header_more_button) =>
          onChange({ vault_list_show_header_more_button })
        }
      />
      <SwitchRow
        label={t("modal.app_settings.field.lifecycle_open_file_manager_on_open")}
        hint={t("modal.app_settings.field.lifecycle_open_file_manager_on_open_help")}
        value={config.lifecycle_open_file_manager_on_open}
        onValueChange={(lifecycle_open_file_manager_on_open) =>
          onChange({ lifecycle_open_file_manager_on_open })
        }
      />
      <SwitchRow
        label={t("modal.app_settings.field.lifecycle_keep_open_on_wake")}
        hint={t("modal.app_settings.field.lifecycle_keep_open_on_wake_help")}
        value={config.lifecycle_keep_open_on_wake}
        onValueChange={(lifecycle_keep_open_on_wake) => onChange({ lifecycle_keep_open_on_wake })}
      />
      <SwitchRow
        label={t("modal.app_settings.field.lifecycle_confirm_close_now")}
        hint={t("modal.app_settings.field.lifecycle_confirm_close_now_help")}
        value={config.lifecycle_confirm_close_now}
        onValueChange={(lifecycle_confirm_close_now) => onChange({ lifecycle_confirm_close_now })}
      />
      <SwitchRow
        label={t("modal.app_settings.field.lifecycle_confirm_quit_now")}
        hint={t("modal.app_settings.field.lifecycle_confirm_quit_now_help_phone")}
        value={config.lifecycle_confirm_quit_now}
        onValueChange={(lifecycle_confirm_quit_now) => onChange({ lifecycle_confirm_quit_now })}
      />
      <SwitchRow
        label={t("modal.app_settings.field.lifecycle_confirm_stop")}
        hint={t("modal.app_settings.field.lifecycle_confirm_stop_help")}
        value={config.lifecycle_confirm_stop}
        onValueChange={(lifecycle_confirm_stop) => onChange({ lifecycle_confirm_stop })}
      />
      <SwitchRow
        label={t("modal.app_settings.field.lifecycle_confirm_lock")}
        hint={t("modal.app_settings.field.lifecycle_confirm_lock_help")}
        value={config.lifecycle_confirm_lock}
        onValueChange={(lifecycle_confirm_lock) => onChange({ lifecycle_confirm_lock })}
      />
    </View>
  );
}

function VaultListFields({
  config,
  onChange,
}: {
  config: AppSettingsConfig["ui"];
  onChange: (patch: Partial<AppSettingsConfig["ui"]>) => void;
}) {
  const { t } = useTranslation();
  return (
    <View style={styles.fields}>
      <FieldHint>{t("modal.app_settings.section.vault_list_intro")}</FieldHint>

      <SwitchRow
        label={t("modal.app_settings.field.vault_list_show_drag")}
        hint={t("modal.app_settings.field.vault_list_show_drag_help")}
        value={config.vault_list_show_drag}
        onValueChange={(vault_list_show_drag) => onChange({ vault_list_show_drag })}
      />
      <SwitchRow
        label={t("modal.app_settings.field.vault_list_show_create_button")}
        value={config.vault_list_show_create_button}
        onValueChange={(vault_list_show_create_button) =>
          onChange({ vault_list_show_create_button })
        }
      />
      <SwitchRow
        label={t("modal.app_settings.field.vault_list_show_search_button")}
        value={config.vault_list_show_search_button}
        onValueChange={(vault_list_show_search_button) =>
          onChange({ vault_list_show_search_button })
        }
      />
      <SwitchRow
        label={t("modal.app_settings.field.vault_list_keep_search")}
        value={config.vault_list_keep_search}
        onValueChange={(vault_list_keep_search) => onChange({ vault_list_keep_search })}
        hint={t("modal.app_settings.field.vault_list_keep_search_help")}
      />
      <SwitchRow
        label={t("modal.app_settings.field.vault_list_show_sort_button")}
        value={config.vault_list_show_sort_button}
        onValueChange={(vault_list_show_sort_button) => onChange({ vault_list_show_sort_button })}
      />
      <SwitchRow
        label={t("modal.app_settings.field.vault_list_show_view_button")}
        value={config.vault_list_show_view_button}
        onValueChange={(vault_list_show_view_button) => onChange({ vault_list_show_view_button })}
      />
      <SwitchRow
        label={t("modal.app_settings.field.vault_list_show_vault_more_button")}
        value={config.vault_list_show_vault_more_button}
        onValueChange={(vault_list_show_vault_more_button) =>
          onChange({ vault_list_show_vault_more_button })
        }
      />
      <SwitchRow
        label={t("modal.app_settings.field.vault_list_show_vault_settings_button")}
        value={config.vault_list_show_vault_settings_button}
        onValueChange={(vault_list_show_vault_settings_button) =>
          onChange({ vault_list_show_vault_settings_button })
        }
      />
    </View>
  );
}

function GroupsPrefsFields({
  config,
  onChange,
}: {
  config: AppSettingsConfig["ui"];
  onChange: (patch: Partial<AppSettingsConfig["ui"]>) => void;
}) {
  const { t } = useTranslation();
  return (
    <View style={styles.fields}>
      <FieldHint>{t("modal.app_settings.section.groups_settings_intro")}</FieldHint>

      <SwitchRow
        label={t("modal.app_settings.field.vault_list_show_group_settings_button")}
        value={config.vault_list_show_group_settings_button}
        onValueChange={(vault_list_show_group_settings_button) =>
          onChange({ vault_list_show_group_settings_button })
        }
      />
      <SwitchRow
        label={t("modal.app_settings.field.vault_list_allow_drag_into_group")}
        hint={t("modal.app_settings.field.vault_list_allow_drag_into_group_help")}
        value={config.vault_list_allow_drag_into_group}
        onValueChange={(vault_list_allow_drag_into_group) =>
          onChange({ vault_list_allow_drag_into_group })
        }
      />
    </View>
  );
}

function LoggingFields({
  config,
  locale,
  onChange,
}: {
  config: AppSettingsConfig["logging"];
  locale: string;
  onChange: (patch: Partial<AppSettingsConfig["logging"]>) => void;
}) {
  const { t } = useTranslation();

  const keepLastOptions = useMemo<SelectOption<string>[]>(() => {
    const options: SelectOption<string>[] = LOG_KEEP_LAST_ENTRY_OPTIONS.map((entries) => ({
      value: String(entries),
      label: formatKeepLast(t, locale, entries),
    }));
    options.push({
      value: String(LOG_KEEP_LAST_UNLIMITED),
      label: formatKeepLast(t, locale, LOG_KEEP_LAST_UNLIMITED),
    });
    return options;
  }, [locale, t]);

  const keepLastValue = String(
    config.keep_last_entries === LOG_KEEP_LAST_UNLIMITED
      ? LOG_KEEP_LAST_UNLIMITED
      : config.keep_last_entries,
  );

  return (
    <View style={styles.fields}>
      <FieldHint>{t("modal.app_settings.section.logging_intro")}</FieldHint>

      <SwitchRow
        label={t("modal.app_settings.field.logging_enabled_label")}
        hint={t("modal.app_settings.field.logging_enabled_help")}
        value={config.enabled}
        onValueChange={(enabled) => onChange({ enabled })}
      />

      <FieldGroup
        label={t("modal.app_settings.field.logging_level")}
        hint={t("modal.app_settings.field.logging_level_help")}
        disabled={!config.enabled}
      >
        <View
          style={styles.optionsCol}
          accessibilityRole="radiogroup"
          accessibilityLabel={t("modal.app_settings.field.logging_level")}
        >
          {LOG_LEVEL_PRESETS.map((level) => (
            <PolicyRadioOption
              key={level}
              value={level}
              checked={config.level === level}
              disabled={!config.enabled}
              title={t(`modal.app_settings.option.logging_level.${level}`)}
              description={t(`modal.app_settings.option.logging_level.${level}_desc` as I18nKey)}
              badge={level === "info" ? "recommended" : undefined}
              onSelect={() => onChange({ level })}
            />
          ))}
        </View>
      </FieldGroup>

      <FieldGroup
        label={t("modal.app_settings.field.logging_keep_last")}
        hint={t("modal.app_settings.field.logging_keep_last_help", {
          perFile: String(LOG_ENTRIES_PER_FILE),
        })}
        disabled={!config.enabled}
      >
        <Select<string>
          value={keepLastValue}
          options={keepLastOptions}
          disabled={!config.enabled}
          title={t("modal.app_settings.field.logging_keep_last")}
          accessibilityLabel={t("modal.app_settings.field.logging_keep_last")}
          onChange={(next) => {
            const parsed = Number.parseInt(next, 10);
            onChange({
              keep_last_entries: Number.isNaN(parsed) ? LOG_KEEP_LAST_UNLIMITED : parsed,
              entries_per_file: LOG_ENTRIES_PER_FILE,
            });
          }}
        />
      </FieldGroup>
    </View>
  );
}

function FieldGroup({
  label,
  hint,
  disabled = false,
  children,
}: {
  label: string;
  hint?: string;
  disabled?: boolean;
  children: React.ReactNode;
}) {
  return (
    <View style={styles.fieldGroup}>
      <FieldLabel disabled={disabled}>{label}</FieldLabel>
      {hint ? <FieldHint disabled={disabled}>{hint}</FieldHint> : null}
      {children}
    </View>
  );
}

function PasswordsFields({
  config,
  onChange,
}: {
  config: AppSettingsConfig["passwords"];
  onChange: (patch: Partial<AppSettingsConfig["passwords"]>) => void;
}) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  const vaultEntropyBits = generatedPasswordEntropyBits(config.generated_vault_length);
  const sevenZipEntropyBits = generatedPasswordEntropyBits(config.generated_seven_zip_length);

  return (
    <View style={styles.fields}>
      <FieldHint>{t("modal.app_settings.section.passwords_intro")}</FieldHint>

      <FieldGroup
        label={t("modal.app_settings.field.passwords.clipboard_clear_seconds")}
        hint={t("modal.app_settings.field.passwords.clipboard_clear_seconds_help")}
      >
        <IntegerInput
          min={PASSWORD_CLIPBOARD_CLEAR_SECONDS_MIN}
          max={PASSWORD_CLIPBOARD_CLEAR_SECONDS_MAX}
          value={config.clipboard_clear_seconds}
          onChange={(clipboard_clear_seconds) => onChange({ clipboard_clear_seconds })}
        />
        {Platform.OS === "android" ? (
          <FieldHint>{t("modal.help.body.security.7")}</FieldHint>
        ) : null}
      </FieldGroup>

      <FieldGroup
        label={t("modal.app_settings.field.passwords.generated_vault_length")}
        hint={t("modal.app_settings.field.passwords.generated_vault_length_help")}
      >
        <IntegerInput
          min={GENERATED_PASSWORD_LENGTH_MIN}
          max={GENERATED_PASSWORD_LENGTH_MAX}
          value={config.generated_vault_length}
          onChange={(generated_vault_length) => onChange({ generated_vault_length })}
        />
        <Text style={[typography.mono, { color: colors.onSurfaceVariant }]}>
          {t("modal.app_settings.field.passwords.entropy_estimate", {
            length: String(config.generated_vault_length),
            bits: String(vaultEntropyBits),
          })}
        </Text>
      </FieldGroup>

      <FieldGroup
        label={t("modal.app_settings.field.passwords.generated_seven_zip_length")}
        hint={t("modal.app_settings.field.passwords.generated_seven_zip_length_help")}
      >
        <IntegerInput
          min={GENERATED_PASSWORD_LENGTH_MIN}
          max={GENERATED_PASSWORD_LENGTH_MAX}
          value={config.generated_seven_zip_length}
          onChange={(generated_seven_zip_length) => onChange({ generated_seven_zip_length })}
        />
        <Text style={[typography.mono, { color: colors.onSurfaceVariant }]}>
          {t("modal.app_settings.field.passwords.entropy_estimate", {
            length: String(config.generated_seven_zip_length),
            bits: String(sevenZipEntropyBits),
          })}
        </Text>
      </FieldGroup>

      <FieldHint>{t("modal.app_settings.field.passwords.generator_info")}</FieldHint>
    </View>
  );
}

function HiddenVaultsFields({
  alwaysShowHiddenVaults,
  onAlwaysShowHiddenVaultsChange,
  showHiddenVaultsSession,
  onShowHiddenVaultsSessionChange,
}: {
  alwaysShowHiddenVaults: boolean;
  onAlwaysShowHiddenVaultsChange: (value: boolean) => void;
  showHiddenVaultsSession: boolean;
  onShowHiddenVaultsSessionChange: (value: boolean) => void;
}) {
  const { t } = useTranslation();
  return (
    <View style={styles.fields}>
      <FieldHint>{t("modal.app_settings.section.hidden_vaults_intro")}</FieldHint>
      <SwitchRow
        label={t("modal.app_settings.field.show_hidden_vaults_session")}
        hint={t("modal.app_settings.field.show_hidden_vaults_session_help")}
        value={showHiddenVaultsSession}
        onValueChange={onShowHiddenVaultsSessionChange}
      />
      <SwitchRow
        label={t("modal.app_settings.field.always_show_hidden_vaults")}
        hint={t("modal.app_settings.field.always_show_hidden_vaults_help")}
        value={alwaysShowHiddenVaults}
        onValueChange={onAlwaysShowHiddenVaultsChange}
      />
    </View>
  );
}

function formatKeepLast(
  t: ReturnType<typeof useTranslation>["t"],
  locale: string,
  entries: number,
): string {
  if (entries === LOG_KEEP_LAST_UNLIMITED) {
    return t("modal.app_settings.option.logging_keep_last.unlimited");
  }
  const files = logFileCountForKeepLast(entries);
  return t("modal.app_settings.option.logging_keep_last.entries", {
    entries: entries.toLocaleString(locale),
    files: String(files),
  });
}

const styles = StyleSheet.create({
  content: { gap: spacing.sm, paddingBottom: spacing.sm },
  fields: { gap: spacing.md },
  fieldGroup: { gap: spacing.xs },
  optionsCol: { gap: spacing.sm },
  footerCol: { gap: spacing.md },
});
