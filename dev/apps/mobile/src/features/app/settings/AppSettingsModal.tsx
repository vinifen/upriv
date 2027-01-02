import {
  FolderSessionDraft,
  hereDevice,
  useAppSettingsDraft,
  useDataFolderIntegrityClose,
  useDeviceInfo,
  useThemeChoice,
  type ThemeChoice,
} from "@upriv/shared/react";
import { useEffect, useMemo, useState } from "react";
import { Platform, StyleSheet, View } from "react-native";
import {
  APP_BACKUP_LIST,
  APP_SETTINGS_SECTIONS,
  APP_UNLOCKED_LIST,
  DATE_ORDERS,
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
  TIME_FORMATS,
  dateFormatSample,
  catalogTranslator,
  generatedPasswordEntropyBits,
  holdsTooNew,
  listDraftBlocks,
  logFileCountForKeepLast,
  dataFolderGoneRpcError,
  themeSwatches,
  type AppSettings,
  type AppSettingsSectionId,
  type LocaleId,
  type UiTheme,
} from "@upriv/shared";
import { useAppSettingsContext } from "./AppSettingsContext";
import { useTranslation, type I18nKey } from "@/i18n";
import { loadMobileLocaleSync } from "@/i18n/loadMobileLocale";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";
import { Modal, SaveFooter, SavingFields, Select, type SelectOption } from "@/components/ui";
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
import { Text } from "@/components/ui/Text";
import { mobileErrorI18nKey } from "@/lib/errorMessages";
import {
  useDeviceService,
  useFolderListService,
  useTooNew,
  useDataFolderService,
} from "@/platform/services";

interface AppSettingsModalProps {
  open: boolean;
  onClose: () => void;
  /** Report unsaved draft so the list shell can refuse opening Data folder / Groups. */
  onDirtyChange?: (dirty: boolean) => void;
  /** A vault is open: this device's unlocked folders keep their rows and choice. */
  hasOpenVault?: boolean;
  /** List toast. */
  onNotice: (message: string, durationMs?: number) => void;
  /** A vault's display name, by id, for what a save says. */
  vaultName?: (vaultId: string) => string;
}

/**
 * App settings for the data folder in use. Creating groups lives in
 * `VaultGroupsModal` (gear menu), and the data folder in `DataFolderModal`.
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
  const dataFolderService = useDataFolderService();
  const here = hereDevice(useDeviceInfo(useDeviceService()));
  const hereId = here?.id ?? null;
  const settingsTooNew = holdsTooNew(useTooNew(), "app_settings");
  const source = useAppSettingsContext();
  const { getSettingsSnapshot, reportDataFolderIntegrityFailure } = source;
  const draft = useAppSettingsDraft({
    open,
    onClose,
    source,
    folderLists: useFolderListService(),
    hereId,
    hasOpenVault,
    onNotice,
    vaultName,
    t,
    textsOf: async (saved) => catalogTranslator(loadMobileLocaleSync(saved)),
    errorKey: (error) => mobileErrorI18nKey(error, "error.settings_save_failed"),
  });
  const { form, base, patch, dirty, save, question } = draft;
  const themeChoice = useThemeChoice(form.ui.theme, (change) => patch("ui", change));

  useEffect(() => {
    onDirtyChange?.(dirty);
    return () => onDirtyChange?.(false);
  }, [dirty, onDirtyChange]);

  const [resolveFailure, setResolveFailure] = useState<unknown>(null);
  useEffect(() => {
    setResolveFailure(null);
    if (!open) return;
    let current = true;
    dataFolderService
      .resolve({ initialSettings: { locale: getSettingsSnapshot().ui.locale } })
      .then((resolved) => {
        if (current && resolved.status !== "found") setResolveFailure(dataFolderGoneRpcError());
      })
      .catch((error: unknown) => {
        if (current) setResolveFailure(error);
      });
    return () => {
      current = false;
    };
  }, [getSettingsSnapshot, open, dataFolderService]);
  useDataFolderIntegrityClose(open, resolveFailure, reportDataFolderIntegrityFailure, onClose);

  if (!open) return null;

  const listsBlocked =
    listDraftBlocks(
      base.unlocked_folders.devices,
      form.unlocked_folders.devices,
      APP_UNLOCKED_LIST,
      hereId,
    ) ||
    listDraftBlocks(
      base.backup_folders.devices,
      form.backup_folders.devices,
      APP_BACKUP_LIST,
      hereId,
    );

  const renderSection = (sectionId: AppSettingsSectionId) => {
    switch (sectionId) {
      case "language":
        return <LanguageFields settings={form.ui} onChange={(change) => patch("ui", change)} />;
      case "themes":
        return <ThemesFields theme={form.ui.theme} choice={themeChoice} />;
      case "general":
        return <GeneralFields settings={form.ui} onChange={(change) => patch("ui", change)} />;
      case "passwords":
        return (
          <PasswordsFields
            settings={form.passwords}
            onChange={(change) => patch("passwords", change)}
          />
        );
      case "unlocked_folders":
        return (
          <AppUnlockedFoldersSection
            settings={form.unlocked_folders}
            saved={base.unlocked_folders}
            here={here}
            lockedHint={hasOpenVault ? t("modal.app_settings.field.unlocked_folders.locked") : null}
            onChange={(change) => patch("unlocked_folders", change)}
          />
        );
      case "backup_folders":
        return (
          <AppBackupsSection
            settings={form.backup_folders}
            saved={base.backup_folders}
            here={here}
            onChange={(change) => patch("backup_folders", change)}
          />
        );
      case "vault_list":
        return <VaultListFields settings={form.ui} onChange={(change) => patch("ui", change)} />;
      case "groups":
        return <GroupDragFields settings={form.ui} onChange={(change) => patch("ui", change)} />;
      case "logging":
        return (
          <LoggingFields
            settings={form.logging}
            locale={locale}
            onChange={(change) => patch("logging", change)}
          />
        );
      case "hidden_vaults":
        return (
          <HiddenVaultsFields
            alwaysShowHiddenVaults={form.ui.always_show_hidden_vaults}
            onAlwaysShowHiddenVaultsChange={(always_show_hidden_vaults) =>
              patch("ui", { always_show_hidden_vaults })
            }
            showHiddenVaultsSession={draft.showHidden}
            onShowHiddenVaultsSessionChange={draft.setShowHidden}
          />
        );
    }
  };

  return (
    <FolderSessionDraft.Provider value={draft.sessions}>
      <Modal
        open
        title={t("modal.app_settings.title")}
        titleIcon="settings"
        onClose={question.requestClose}
        size="page"
        footer={
          settingsTooNew ? undefined : (
            <SaveFooter
              save={save}
              question={question}
              canSave={dirty && !listsBlocked}
              onSave={draft.submit}
            />
          )
        }
      >
        <SavingFields saving={save.saving} slow={save.slow} question={question}>
          {settingsTooNew ? (
            <Text
              accessibilityRole="alert"
              style={[typography.caption, { color: colors.onSurface }]}
            >
              {t("modal.app_settings.too_new")}
            </Text>
          ) : null}
          {APP_SETTINGS_SECTIONS.map((sectionId) => (
            <SettingsAccordionSection
              key={sectionId}
              title={t(`modal.app_settings.section.${sectionId}`)}
              readOnly={settingsTooNew}
            >
              {renderSection(sectionId)}
            </SettingsAccordionSection>
          ))}
        </SavingFields>
      </Modal>
    </FolderSessionDraft.Provider>
  );
}

function LanguageFields({
  settings,
  onChange,
}: {
  settings: AppSettings["ui"];
  onChange: (patch: Partial<AppSettings["ui"]>) => void;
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
            checked={settings.locale === loc}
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
  theme: current,
  choice: { other, otherChecked, choose },
}: {
  theme: UiTheme;
  choice: ThemeChoice;
}) {
  const { t } = useTranslation();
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
              checked={current === theme}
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
  settings,
  onChange,
}: {
  settings: AppSettings["ui"];
  onChange: (patch: Partial<AppSettings["ui"]>) => void;
}) {
  const { t, dateFormat } = useTranslation();
  return (
    <View style={styles.fields}>
      <FieldHint>{t("modal.app_settings.section.general_intro")}</FieldHint>

      <FieldGroup
        label={t("modal.app_settings.field.date_order")}
        hint={t("modal.app_settings.field.date_order_help")}
      >
        <Select
          title={t("modal.app_settings.field.date_order")}
          accessibilityLabel={t("modal.app_settings.field.date_order")}
          value={settings.date_order}
          options={DATE_ORDERS.map((dateOrder) => ({
            value: dateOrder,
            label: `${t(`modal.app_settings.option.date_order.${dateOrder}`)} · ${
              dateFormatSample({ ...dateFormat, dateOrder }).date
            }`,
          }))}
          onChange={(date_order) => onChange({ date_order })}
        />
      </FieldGroup>
      <FieldGroup label={t("modal.app_settings.field.time_format")}>
        <Select
          title={t("modal.app_settings.field.time_format")}
          accessibilityLabel={t("modal.app_settings.field.time_format")}
          value={settings.time_format}
          options={TIME_FORMATS.map((timeFormat) => ({
            value: timeFormat,
            label: `${t(`modal.app_settings.option.time_format.${timeFormat}`)} · ${
              dateFormatSample({ ...dateFormat, timeFormat }).hour
            }`,
          }))}
          onChange={(time_format) => onChange({ time_format })}
        />
      </FieldGroup>
      <SwitchRow
        label={t("modal.app_settings.field.vault_list_show_header_more_button")}
        value={settings.vault_list_show_header_more_button}
        onValueChange={(vault_list_show_header_more_button) =>
          onChange({ vault_list_show_header_more_button })
        }
      />
      <SwitchRow
        label={t("modal.app_settings.field.lifecycle_open_file_manager_on_open")}
        hint={t("modal.app_settings.field.lifecycle_open_file_manager_on_open_help")}
        value={settings.lifecycle_open_file_manager_on_open}
        onValueChange={(lifecycle_open_file_manager_on_open) =>
          onChange({ lifecycle_open_file_manager_on_open })
        }
      />
      <SwitchRow
        label={t("modal.app_settings.field.lifecycle_keep_open_on_wake")}
        hint={t("modal.app_settings.field.lifecycle_keep_open_on_wake_help")}
        value={settings.lifecycle_keep_open_on_wake}
        onValueChange={(lifecycle_keep_open_on_wake) => onChange({ lifecycle_keep_open_on_wake })}
      />
      <SwitchRow
        label={t("modal.app_settings.field.lifecycle_confirm_close_now")}
        hint={t("modal.app_settings.field.lifecycle_confirm_close_now_help")}
        value={settings.lifecycle_confirm_close_now}
        onValueChange={(lifecycle_confirm_close_now) => onChange({ lifecycle_confirm_close_now })}
      />
      <SwitchRow
        label={t("modal.app_settings.field.lifecycle_confirm_quit_now")}
        hint={t("modal.app_settings.field.lifecycle_confirm_quit_now_help_phone")}
        value={settings.lifecycle_confirm_quit_now}
        onValueChange={(lifecycle_confirm_quit_now) => onChange({ lifecycle_confirm_quit_now })}
      />
      <SwitchRow
        label={t("modal.app_settings.field.lifecycle_confirm_stop")}
        hint={t("modal.app_settings.field.lifecycle_confirm_stop_help")}
        value={settings.lifecycle_confirm_stop}
        onValueChange={(lifecycle_confirm_stop) => onChange({ lifecycle_confirm_stop })}
      />
      <SwitchRow
        label={t("modal.app_settings.field.lifecycle_confirm_lock")}
        hint={t("modal.app_settings.field.lifecycle_confirm_lock_help")}
        value={settings.lifecycle_confirm_lock}
        onValueChange={(lifecycle_confirm_lock) => onChange({ lifecycle_confirm_lock })}
      />
    </View>
  );
}

function VaultListFields({
  settings,
  onChange,
}: {
  settings: AppSettings["ui"];
  onChange: (patch: Partial<AppSettings["ui"]>) => void;
}) {
  const { t } = useTranslation();
  return (
    <View style={styles.fields}>
      <FieldHint>{t("modal.app_settings.section.vault_list_intro")}</FieldHint>

      <SwitchRow
        label={t("modal.app_settings.field.vault_list_show_drag")}
        hint={t("modal.app_settings.field.vault_list_show_drag_help")}
        value={settings.vault_list_show_drag}
        onValueChange={(vault_list_show_drag) => onChange({ vault_list_show_drag })}
      />
      <SwitchRow
        label={t("modal.app_settings.field.vault_list_show_create_button")}
        value={settings.vault_list_show_create_button}
        onValueChange={(vault_list_show_create_button) =>
          onChange({ vault_list_show_create_button })
        }
      />
      <SwitchRow
        label={t("modal.app_settings.field.vault_list_show_search_button")}
        value={settings.vault_list_show_search_button}
        onValueChange={(vault_list_show_search_button) =>
          onChange({ vault_list_show_search_button })
        }
      />
      <SwitchRow
        label={t("modal.app_settings.field.vault_list_keep_search")}
        value={settings.vault_list_keep_search}
        onValueChange={(vault_list_keep_search) => onChange({ vault_list_keep_search })}
        hint={t("modal.app_settings.field.vault_list_keep_search_help")}
      />
      <SwitchRow
        label={t("modal.app_settings.field.vault_list_show_sort_button")}
        value={settings.vault_list_show_sort_button}
        onValueChange={(vault_list_show_sort_button) => onChange({ vault_list_show_sort_button })}
      />
      <SwitchRow
        label={t("modal.app_settings.field.vault_list_show_view_button")}
        value={settings.vault_list_show_view_button}
        onValueChange={(vault_list_show_view_button) => onChange({ vault_list_show_view_button })}
      />
      <SwitchRow
        label={t("modal.app_settings.field.vault_list_show_vault_more_button")}
        value={settings.vault_list_show_vault_more_button}
        onValueChange={(vault_list_show_vault_more_button) =>
          onChange({ vault_list_show_vault_more_button })
        }
      />
      <SwitchRow
        label={t("modal.app_settings.field.vault_list_show_vault_settings_button")}
        value={settings.vault_list_show_vault_settings_button}
        onValueChange={(vault_list_show_vault_settings_button) =>
          onChange({ vault_list_show_vault_settings_button })
        }
      />
    </View>
  );
}

function GroupDragFields({
  settings,
  onChange,
}: {
  settings: AppSettings["ui"];
  onChange: (patch: Partial<AppSettings["ui"]>) => void;
}) {
  const { t } = useTranslation();
  return (
    <View style={styles.fields}>
      <FieldHint>{t("modal.app_settings.section.groups_settings_intro")}</FieldHint>

      <SwitchRow
        label={t("modal.app_settings.field.vault_list_show_group_settings_button")}
        value={settings.vault_list_show_group_settings_button}
        onValueChange={(vault_list_show_group_settings_button) =>
          onChange({ vault_list_show_group_settings_button })
        }
      />
      <SwitchRow
        label={t("modal.app_settings.field.vault_list_allow_drag_into_group")}
        hint={t("modal.app_settings.field.vault_list_allow_drag_into_group_help")}
        value={settings.vault_list_allow_drag_into_group}
        onValueChange={(vault_list_allow_drag_into_group) =>
          onChange({ vault_list_allow_drag_into_group })
        }
      />
    </View>
  );
}

function LoggingFields({
  settings,
  locale,
  onChange,
}: {
  settings: AppSettings["logging"];
  locale: string;
  onChange: (patch: Partial<AppSettings["logging"]>) => void;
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
    settings.keep_last_entries === LOG_KEEP_LAST_UNLIMITED
      ? LOG_KEEP_LAST_UNLIMITED
      : settings.keep_last_entries,
  );

  return (
    <View style={styles.fields}>
      <FieldHint>{t("modal.app_settings.section.logging_intro")}</FieldHint>

      <SwitchRow
        label={t("modal.app_settings.field.logging_enabled_label")}
        hint={t("modal.app_settings.field.logging_enabled_help")}
        value={settings.enabled}
        onValueChange={(enabled) => onChange({ enabled })}
      />

      <FieldGroup
        label={t("modal.app_settings.field.logging_level")}
        hint={t("modal.app_settings.field.logging_level_help")}
        disabled={!settings.enabled}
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
              checked={settings.level === level}
              disabled={!settings.enabled}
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
        disabled={!settings.enabled}
      >
        <Select<string>
          value={keepLastValue}
          options={keepLastOptions}
          disabled={!settings.enabled}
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
  settings,
  onChange,
}: {
  settings: AppSettings["passwords"];
  onChange: (patch: Partial<AppSettings["passwords"]>) => void;
}) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  const vaultEntropyBits = generatedPasswordEntropyBits(settings.generated_vault_length);
  const sevenZipEntropyBits = generatedPasswordEntropyBits(settings.generated_seven_zip_length);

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
          value={settings.clipboard_clear_seconds}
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
          value={settings.generated_vault_length}
          onChange={(generated_vault_length) => onChange({ generated_vault_length })}
        />
        <Text style={[typography.mono, { color: colors.onSurfaceVariant }]}>
          {t("modal.app_settings.field.passwords.entropy_estimate", {
            length: String(settings.generated_vault_length),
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
          value={settings.generated_seven_zip_length}
          onChange={(generated_seven_zip_length) => onChange({ generated_seven_zip_length })}
        />
        <Text style={[typography.mono, { color: colors.onSurfaceVariant }]}>
          {t("modal.app_settings.field.passwords.entropy_estimate", {
            length: String(settings.generated_seven_zip_length),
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
  fields: { gap: spacing.md },
  fieldGroup: { gap: spacing.xs },
  optionsCol: { gap: spacing.sm },
});
