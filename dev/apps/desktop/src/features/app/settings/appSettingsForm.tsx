import { useId } from "react";
import { Select, SwitchRow } from "@/components/ui";
import { FolderList } from "@/components/folder-list";
import {
  DisplayNameFieldError,
  IntegerInput,
  PolicyRadioOption,
  settingsControlClass,
  SettingsField,
  SettingsFormGrid,
  driverNotice,
  usePickFolder,
  useListOnScreen,
  type UnlockedFolderDriver,
} from "@/components/settings";
import { useTranslation } from "@/i18n";
import {
  APP_BACKUP_LIST,
  APP_UNLOCKED_LIST,
  DATE_ORDERS,
  GENERATED_PASSWORD_LENGTH_MAX,
  GENERATED_PASSWORD_LENGTH_MIN,
  LOG_ENTRIES_PER_FILE,
  LOG_KEEP_LAST_DEFAULT,
  LOG_KEEP_LAST_ENTRY_OPTIONS,
  LOG_KEEP_LAST_UNLIMITED,
  LOG_LEVEL_PRESETS,
  MAIN_THEMES,
  OTHER_THEMES,
  PASSWORD_CLIPBOARD_CLEAR_SECONDS_MAX,
  PASSWORD_CLIPBOARD_CLEAR_SECONDS_MIN,
  SUPPORTED_LOCALES,
  TIME_FORMATS,
  VAULT_DISPLAY_NAME_MAX_LENGTH,
  fixedBackupFolders,
  appUnlockedFixedFolders,
  besideFolder,
  dateFormatSample,
  dataFolderBackupsFolder,
  encryptedFolderUnchosen,
  generatedPasswordEntropyBits,
  liveDisplayNameError,
  isPhoneSystem,
  logFileCountForKeepLast,
  themeSwatches,
  type AppSettings,
  type HereDevice,
  type UiTheme,
  type VaultGroup,
  type VaultListItem,
} from "@upriv/shared";
import type { ThemeChoice } from "@upriv/shared/react";
import { GroupedVaultPicker } from "@/features/vaults/list/modals/GroupedVaultPicker";

interface SectionPatchProps<S extends keyof AppSettings> {
  settings: AppSettings[S];
  onChange: (patch: Partial<AppSettings[S]>) => void;
}

export function AppSettingsLanguageSection({ settings, onChange }: SectionPatchProps<"ui">) {
  const { t } = useTranslation();
  const localeGroup = useId();

  return (
    <SettingsFormGrid>
      <p className="text-xs leading-relaxed text-on-surface-variant">
        {t("modal.app_settings.section.language_intro")}
      </p>

      <div
        role="radiogroup"
        aria-label={t("modal.app_settings.section.language")}
        className="grid gap-2"
      >
        {SUPPORTED_LOCALES.map((locale) => (
          <PolicyRadioOption
            key={locale}
            groupName={localeGroup}
            value={locale}
            checked={settings.locale === locale}
            title={t(`modal.app_settings.option.locale.${locale}`)}
            description={t(`modal.app_settings.option.locale.${locale}_desc`)}
            badge={locale === "en" ? "default" : undefined}
            onSelect={() => onChange({ locale })}
          />
        ))}
      </div>
    </SettingsFormGrid>
  );
}

function ThemePreview({ theme }: { theme: UiTheme }) {
  return (
    <span
      aria-hidden
      className="inline-flex overflow-hidden rounded-full ring-1 ring-on-surface/25"
    >
      {themeSwatches(theme).map((color) => (
        <span key={color} className="h-4 w-4" style={{ backgroundColor: color }} />
      ))}
    </span>
  );
}

export function AppSettingsThemesSection({
  theme: current,
  choice: { other, otherChecked, choose },
}: {
  theme: UiTheme;
  choice: ThemeChoice;
}) {
  const { t } = useTranslation();
  const themeGroup = useId();
  const otherLabel = t("modal.app_settings.option.theme.other");
  const options = OTHER_THEMES.map((theme) => ({
    value: theme,
    label: t(`modal.app_settings.option.theme.${theme}`),
    icon: <ThemePreview theme={theme} />,
  }));
  return (
    <SettingsFormGrid>
      <SettingsField
        label={t("modal.app_settings.field.theme")}
        hint={t("modal.app_settings.field.theme_help")}
      >
        <div
          role="radiogroup"
          aria-label={t("modal.app_settings.field.theme")}
          className="grid gap-2"
        >
          {MAIN_THEMES.map((theme) => (
            <PolicyRadioOption
              key={theme}
              groupName={themeGroup}
              value={theme}
              checked={current === theme}
              icon={<ThemePreview theme={theme} />}
              title={t(`modal.app_settings.option.theme.${theme}`)}
              description={t(`modal.app_settings.option.theme.${theme}_desc`)}
              badge={theme === "dark" ? "default" : undefined}
              onSelect={() => choose(theme)}
            />
          ))}
          <PolicyRadioOption
            groupName={themeGroup}
            value="other"
            checked={otherChecked}
            title={otherLabel}
            onSelect={() => choose(other)}
            footer={
              <Select
                aria-label={otherLabel}
                value={other}
                options={options}
                onChange={choose}
                disabled={!otherChecked}
              />
            }
          />
        </div>
      </SettingsField>
    </SettingsFormGrid>
  );
}

export function AppSettingsGeneralSection({ settings, onChange }: SectionPatchProps<"ui">) {
  const { t, dateFormat } = useTranslation();
  const dateOrderId = useId();
  const timeFormatId = useId();
  const showHeaderMoreId = useId();
  const openFileManagerOnOpenId = useId();
  const keepOpenOnWakeId = useId();
  const confirmCloseNowId = useId();
  const confirmQuitNowId = useId();
  const confirmStopId = useId();
  const confirmLockId = useId();

  return (
    <SettingsFormGrid>
      <p className="text-xs leading-relaxed text-on-surface-variant">
        {t("modal.app_settings.section.general_intro")}
      </p>

      <SettingsField
        label={t("modal.app_settings.field.date_order")}
        htmlFor={dateOrderId}
        hint={t("modal.app_settings.field.date_order_help")}
      >
        <Select
          id={dateOrderId}
          aria-label={t("modal.app_settings.field.date_order")}
          value={settings.date_order}
          options={DATE_ORDERS.map((dateOrder) => ({
            value: dateOrder,
            label: `${t(`modal.app_settings.option.date_order.${dateOrder}`)} · ${
              dateFormatSample({ ...dateFormat, dateOrder }).date
            }`,
          }))}
          onChange={(date_order) => onChange({ date_order })}
        />
      </SettingsField>
      <SettingsField label={t("modal.app_settings.field.time_format")} htmlFor={timeFormatId}>
        <Select
          id={timeFormatId}
          aria-label={t("modal.app_settings.field.time_format")}
          value={settings.time_format}
          options={TIME_FORMATS.map((timeFormat) => ({
            value: timeFormat,
            label: `${t(`modal.app_settings.option.time_format.${timeFormat}`)} · ${
              dateFormatSample({ ...dateFormat, timeFormat }).hour
            }`,
          }))}
          onChange={(time_format) => onChange({ time_format })}
        />
      </SettingsField>
      <SwitchRow
        id={showHeaderMoreId}
        checked={settings.vault_list_show_header_more_button}
        onChange={(vault_list_show_header_more_button) =>
          onChange({ vault_list_show_header_more_button })
        }
        label={t("modal.app_settings.field.vault_list_show_header_more_button")}
      />
      <SwitchRow
        id={openFileManagerOnOpenId}
        checked={settings.lifecycle_open_file_manager_on_open}
        onChange={(lifecycle_open_file_manager_on_open) =>
          onChange({ lifecycle_open_file_manager_on_open })
        }
        label={t("modal.app_settings.field.lifecycle_open_file_manager_on_open")}
        hint={t("modal.app_settings.field.lifecycle_open_file_manager_on_open_help")}
      />
      <SwitchRow
        id={keepOpenOnWakeId}
        checked={settings.lifecycle_keep_open_on_wake}
        onChange={(lifecycle_keep_open_on_wake) => onChange({ lifecycle_keep_open_on_wake })}
        label={t("modal.app_settings.field.lifecycle_keep_open_on_wake")}
        hint={t("modal.app_settings.field.lifecycle_keep_open_on_wake_help")}
      />
      <SwitchRow
        id={confirmCloseNowId}
        checked={settings.lifecycle_confirm_close_now}
        onChange={(lifecycle_confirm_close_now) => onChange({ lifecycle_confirm_close_now })}
        label={t("modal.app_settings.field.lifecycle_confirm_close_now")}
        hint={t("modal.app_settings.field.lifecycle_confirm_close_now_help")}
      />
      <SwitchRow
        id={confirmQuitNowId}
        checked={settings.lifecycle_confirm_quit_now}
        onChange={(lifecycle_confirm_quit_now) => onChange({ lifecycle_confirm_quit_now })}
        label={t("modal.app_settings.field.lifecycle_confirm_quit_now")}
        hint={t("modal.app_settings.field.lifecycle_confirm_quit_now_help")}
      />
      <SwitchRow
        id={confirmStopId}
        checked={settings.lifecycle_confirm_stop}
        onChange={(lifecycle_confirm_stop) => onChange({ lifecycle_confirm_stop })}
        label={t("modal.app_settings.field.lifecycle_confirm_stop")}
        hint={t("modal.app_settings.field.lifecycle_confirm_stop_help")}
      />
      <SwitchRow
        id={confirmLockId}
        checked={settings.lifecycle_confirm_lock}
        onChange={(lifecycle_confirm_lock) => onChange({ lifecycle_confirm_lock })}
        label={t("modal.app_settings.field.lifecycle_confirm_lock")}
        hint={t("modal.app_settings.field.lifecycle_confirm_lock_help")}
      />
    </SettingsFormGrid>
  );
}

export function AppSettingsPasswordsSection({
  settings,
  onChange,
}: SectionPatchProps<"passwords">) {
  const { t } = useTranslation();
  const clearSecondsId = useId();
  const vaultLengthId = useId();
  const sevenZipLengthId = useId();

  const vaultEntropyBits = generatedPasswordEntropyBits(settings.generated_vault_length);
  const sevenZipEntropyBits = generatedPasswordEntropyBits(settings.generated_seven_zip_length);

  return (
    <SettingsFormGrid>
      <p className="text-xs leading-relaxed text-on-surface-variant">
        {t("modal.app_settings.section.passwords_intro")}
      </p>

      <SettingsField
        label={t("modal.app_settings.field.passwords.clipboard_clear_seconds")}
        hint={t("modal.app_settings.field.passwords.clipboard_clear_seconds_help")}
        htmlFor={clearSecondsId}
      >
        <IntegerInput
          id={clearSecondsId}
          min={PASSWORD_CLIPBOARD_CLEAR_SECONDS_MIN}
          max={PASSWORD_CLIPBOARD_CLEAR_SECONDS_MAX}
          value={settings.clipboard_clear_seconds}
          onChange={(clipboard_clear_seconds) => onChange({ clipboard_clear_seconds })}
          className={[settingsControlClass, "font-mono tabular-nums"].join(" ")}
        />
      </SettingsField>

      <SettingsField
        label={t("modal.app_settings.field.passwords.generated_vault_length")}
        hint={t("modal.app_settings.field.passwords.generated_vault_length_help")}
        htmlFor={vaultLengthId}
      >
        <IntegerInput
          id={vaultLengthId}
          min={GENERATED_PASSWORD_LENGTH_MIN}
          max={GENERATED_PASSWORD_LENGTH_MAX}
          value={settings.generated_vault_length}
          onChange={(generated_vault_length) => onChange({ generated_vault_length })}
          className={[settingsControlClass, "font-mono tabular-nums"].join(" ")}
        />
        <p className="font-mono text-xs text-on-surface-variant">
          {t("modal.app_settings.field.passwords.entropy_estimate", {
            length: String(settings.generated_vault_length),
            bits: String(vaultEntropyBits),
          })}
        </p>
      </SettingsField>

      <SettingsField
        label={t("modal.app_settings.field.passwords.generated_seven_zip_length")}
        hint={t("modal.app_settings.field.passwords.generated_seven_zip_length_help")}
        htmlFor={sevenZipLengthId}
      >
        <IntegerInput
          id={sevenZipLengthId}
          min={GENERATED_PASSWORD_LENGTH_MIN}
          max={GENERATED_PASSWORD_LENGTH_MAX}
          value={settings.generated_seven_zip_length}
          onChange={(generated_seven_zip_length) => onChange({ generated_seven_zip_length })}
          className={[settingsControlClass, "font-mono tabular-nums"].join(" ")}
        />
        <p className="font-mono text-xs text-on-surface-variant">
          {t("modal.app_settings.field.passwords.entropy_estimate", {
            length: String(settings.generated_seven_zip_length),
            bits: String(sevenZipEntropyBits),
          })}
        </p>
      </SettingsField>

      <p className="text-xs leading-relaxed text-on-surface-variant">
        {t("modal.app_settings.field.passwords.generator_info")}
      </p>
    </SettingsFormGrid>
  );
}

export function AppSettingsVaultListSection({ settings, onChange }: SectionPatchProps<"ui">) {
  const { t } = useTranslation();
  const vaultListShowDragId = useId();
  const showCreateId = useId();
  const showSearchId = useId();
  const keepSearchId = useId();
  const showSortId = useId();
  const showViewId = useId();
  const showVaultMoreId = useId();
  const showVaultSettingsId = useId();

  return (
    <SettingsFormGrid>
      <p className="text-xs leading-relaxed text-on-surface-variant">
        {t("modal.app_settings.section.vault_list_intro")}
      </p>

      <SwitchRow
        id={vaultListShowDragId}
        checked={settings.vault_list_show_drag}
        onChange={(vault_list_show_drag) => onChange({ vault_list_show_drag })}
        label={t("modal.app_settings.field.vault_list_show_drag")}
        hint={t("modal.app_settings.field.vault_list_show_drag_help")}
      />
      <SwitchRow
        id={showCreateId}
        checked={settings.vault_list_show_create_button}
        onChange={(vault_list_show_create_button) => onChange({ vault_list_show_create_button })}
        label={t("modal.app_settings.field.vault_list_show_create_button")}
      />
      <SwitchRow
        id={showSearchId}
        checked={settings.vault_list_show_search_button}
        onChange={(vault_list_show_search_button) => onChange({ vault_list_show_search_button })}
        label={t("modal.app_settings.field.vault_list_show_search_button")}
      />
      <SwitchRow
        id={keepSearchId}
        checked={settings.vault_list_keep_search}
        onChange={(vault_list_keep_search) => onChange({ vault_list_keep_search })}
        label={t("modal.app_settings.field.vault_list_keep_search")}
        hint={t("modal.app_settings.field.vault_list_keep_search_help")}
      />
      <SwitchRow
        id={showSortId}
        checked={settings.vault_list_show_sort_button}
        onChange={(vault_list_show_sort_button) => onChange({ vault_list_show_sort_button })}
        label={t("modal.app_settings.field.vault_list_show_sort_button")}
      />
      <SwitchRow
        id={showViewId}
        checked={settings.vault_list_show_view_button}
        onChange={(vault_list_show_view_button) => onChange({ vault_list_show_view_button })}
        label={t("modal.app_settings.field.vault_list_show_view_button")}
      />
      <SwitchRow
        id={showVaultMoreId}
        checked={settings.vault_list_show_vault_more_button}
        onChange={(vault_list_show_vault_more_button) =>
          onChange({ vault_list_show_vault_more_button })
        }
        label={t("modal.app_settings.field.vault_list_show_vault_more_button")}
      />
      <SwitchRow
        id={showVaultSettingsId}
        checked={settings.vault_list_show_vault_settings_button}
        onChange={(vault_list_show_vault_settings_button) =>
          onChange({ vault_list_show_vault_settings_button })
        }
        label={t("modal.app_settings.field.vault_list_show_vault_settings_button")}
      />
    </SettingsFormGrid>
  );
}

/** Dragging vaults into groups in the list — not the create-group form (`AppSettingsGroupsSection`). */
export function AppSettingsGroupDragSection({ settings, onChange }: SectionPatchProps<"ui">) {
  const { t } = useTranslation();
  const allowDragIntoGroupId = useId();
  const showGroupSettingsId = useId();

  return (
    <SettingsFormGrid>
      <p className="text-xs leading-relaxed text-on-surface-variant">
        {t("modal.app_settings.section.groups_settings_intro")}
      </p>

      <SwitchRow
        id={showGroupSettingsId}
        checked={settings.vault_list_show_group_settings_button}
        onChange={(vault_list_show_group_settings_button) =>
          onChange({ vault_list_show_group_settings_button })
        }
        label={t("modal.app_settings.field.vault_list_show_group_settings_button")}
      />
      <SwitchRow
        id={allowDragIntoGroupId}
        checked={settings.vault_list_allow_drag_into_group}
        onChange={(vault_list_allow_drag_into_group) =>
          onChange({ vault_list_allow_drag_into_group })
        }
        label={t("modal.app_settings.field.vault_list_allow_drag_into_group")}
        hint={t("modal.app_settings.field.vault_list_allow_drag_into_group_help")}
      />
    </SettingsFormGrid>
  );
}

interface AppSettingsGroupsSectionProps {
  vaults: VaultListItem[];
  groups: VaultGroup[];
  includeHidden?: boolean;
  newGroupName: string;
  groupedVaultIds: string[];
  hidden?: boolean;
  onHiddenChange?: (hidden: boolean) => void;
  onNewGroupNameChange: (name: string) => void;
  onToggleGroupedVault: (vaultId: string) => void;
}

export function AppSettingsGroupsSection({
  vaults,
  groups,
  includeHidden = false,
  newGroupName,
  groupedVaultIds,
  hidden = false,
  onHiddenChange,
  onNewGroupNameChange,
  onToggleGroupedVault,
}: AppSettingsGroupsSectionProps) {
  const { t } = useTranslation();
  const nameId = useId();

  return (
    <SettingsFormGrid>
      <p className="text-xs leading-relaxed text-on-surface-variant">
        {t("modal.app_settings.section.groups_intro")}
      </p>

      <SettingsField label={t("modal.app_settings.field.new_group_name")} htmlFor={nameId}>
        <input
          id={nameId}
          type="text"
          value={newGroupName}
          maxLength={VAULT_DISPLAY_NAME_MAX_LENGTH}
          autoComplete="off"
          spellCheck={false}
          aria-invalid={liveDisplayNameError(newGroupName, { allowEmpty: true }) ? true : undefined}
          onChange={(event) => onNewGroupNameChange(event.target.value)}
          className={settingsControlClass}
          placeholder={t("vault.group.create.name_label")}
        />
        <DisplayNameFieldError name={newGroupName} allowEmpty />
      </SettingsField>

      <div className="space-y-2">
        <p className="font-mono text-xs uppercase tracking-wide text-on-surface-variant">
          {t("vault.group.create.vaults")}
        </p>
        <p className="text-xs leading-relaxed text-on-surface-variant">
          {t("vault.group.create.vaults_help")}
        </p>
        <GroupedVaultPicker
          vaults={vaults}
          groups={groups}
          includeHidden={includeHidden}
          selectedIds={groupedVaultIds}
          onToggle={onToggleGroupedVault}
        />
      </div>

      <SwitchRow
        checked={hidden}
        onChange={(next) => onHiddenChange?.(next)}
        label={t("vault.group.settings.hidden")}
        hint={t("vault.group.settings.hidden_help")}
      />
    </SettingsFormGrid>
  );
}

interface AppSettingsHiddenVaultsSectionProps {
  alwaysShowHiddenVaults: boolean;
  onAlwaysShowHiddenVaultsChange: (value: boolean) => void;
  showHiddenVaultsSession: boolean;
  onShowHiddenVaultsSessionChange: (value: boolean) => void;
}

export function AppSettingsHiddenVaultsSection({
  alwaysShowHiddenVaults,
  onAlwaysShowHiddenVaultsChange,
  showHiddenVaultsSession,
  onShowHiddenVaultsSessionChange,
}: AppSettingsHiddenVaultsSectionProps) {
  const { t } = useTranslation();
  const showHiddenSessionId = useId();
  const alwaysShowHiddenId = useId();

  return (
    <SettingsFormGrid>
      <p className="text-xs leading-relaxed text-on-surface-variant">
        {t("modal.app_settings.section.hidden_vaults_intro")}
      </p>

      <SwitchRow
        id={showHiddenSessionId}
        checked={showHiddenVaultsSession}
        onChange={onShowHiddenVaultsSessionChange}
        label={t("modal.app_settings.field.show_hidden_vaults_session")}
        hint={t("modal.app_settings.field.show_hidden_vaults_session_help")}
      />

      <SwitchRow
        id={alwaysShowHiddenId}
        checked={alwaysShowHiddenVaults}
        onChange={onAlwaysShowHiddenVaultsChange}
        label={t("modal.app_settings.field.always_show_hidden_vaults")}
        hint={t("modal.app_settings.field.always_show_hidden_vaults_help")}
      />
    </SettingsFormGrid>
  );
}

function formatLogKeepLastOption(
  t: ReturnType<typeof useTranslation>["t"],
  locale: string,
  entries: number,
): string {
  if (entries === LOG_KEEP_LAST_UNLIMITED) {
    return t("modal.app_settings.option.logging_keep_last.unlimited");
  }
  const files = logFileCountForKeepLast(entries);
  const label = t("modal.app_settings.option.logging_keep_last.entries", {
    entries: entries.toLocaleString(locale),
    files: String(files),
  });
  if (entries === LOG_KEEP_LAST_DEFAULT) {
    return `${label} — ${t("modal.vault_settings.badge.default")}`;
  }
  return label;
}

export function AppSettingsLoggingSection({ settings, onChange }: SectionPatchProps<"logging">) {
  const { locale, t } = useTranslation();
  const enabledId = useId();
  const levelGroup = useId();
  const keepLastId = useId();

  const keepLastValue =
    settings.keep_last_entries === LOG_KEEP_LAST_UNLIMITED
      ? String(LOG_KEEP_LAST_UNLIMITED)
      : String(settings.keep_last_entries);

  return (
    <SettingsFormGrid>
      <p className="text-xs leading-relaxed text-on-surface-variant">
        {t("modal.app_settings.section.logging_intro")}
      </p>

      <SwitchRow
        id={enabledId}
        checked={settings.enabled}
        onChange={(enabled) => onChange({ enabled })}
        label={t("modal.app_settings.field.logging_enabled_label")}
        hint={t("modal.app_settings.field.logging_enabled_help")}
      />

      <SettingsField
        label={t("modal.app_settings.field.logging_level")}
        hint={t("modal.app_settings.field.logging_level_help")}
        disabled={!settings.enabled}
      >
        <div
          role="radiogroup"
          aria-label={t("modal.app_settings.field.logging_level")}
          className="grid gap-2"
        >
          {LOG_LEVEL_PRESETS.map((level) => (
            <PolicyRadioOption
              key={level}
              groupName={levelGroup}
              value={level}
              checked={settings.level === level}
              disabled={!settings.enabled}
              title={t(`modal.app_settings.option.logging_level.${level}`)}
              description={t(`modal.app_settings.option.logging_level.${level}_desc`)}
              badge={level === "info" ? "recommended" : undefined}
              onSelect={() => onChange({ level })}
            />
          ))}
        </div>
      </SettingsField>

      <SettingsField
        label={t("modal.app_settings.field.logging_keep_last")}
        htmlFor={keepLastId}
        hint={t("modal.app_settings.field.logging_keep_last_help", {
          perFile: String(LOG_ENTRIES_PER_FILE),
        })}
        disabled={!settings.enabled}
      >
        <Select
          id={keepLastId}
          value={keepLastValue}
          disabled={!settings.enabled}
          aria-label={t("modal.app_settings.field.logging_keep_last")}
          onChange={(next) => {
            const parsed = Number.parseInt(next, 10);
            onChange({
              keep_last_entries: Number.isNaN(parsed) ? LOG_KEEP_LAST_UNLIMITED : parsed,
              entries_per_file: LOG_ENTRIES_PER_FILE,
            });
          }}
          options={[
            ...LOG_KEEP_LAST_ENTRY_OPTIONS.map((entries) => ({
              value: String(entries),
              label: formatLogKeepLastOption(t, locale, entries),
            })),
            {
              value: String(LOG_KEEP_LAST_UNLIMITED),
              label: formatLogKeepLastOption(t, locale, LOG_KEEP_LAST_UNLIMITED),
            },
          ]}
        />
      </SettingsField>
    </SettingsFormGrid>
  );
}

interface AppSettingsBackupsSectionProps extends SectionPatchProps<"backup_folders"> {
  /** As loaded: a row loaded as it is keeps its path unchecked. */
  saved: AppSettings["backup_folders"];
  here: HereDevice | null;
  /** The data folder in use: the Data folder choice keeps backups beside its `.upriv`. */
  dataFolderPath: string | null;
}

/** Where backups go on this device for every vault that follows the app's list. */
export function AppSettingsBackupsSection({
  settings,
  onChange,
  saved,
  here,
  dataFolderPath,
}: AppSettingsBackupsSectionProps) {
  const { t } = useTranslation();
  const list = useListOnScreen({
    list: "backup_folder",
    groups: settings.devices,
    saved: saved.devices,
    policy: APP_BACKUP_LIST,
    here,
    vaultId: null,
  });
  const pickFolder = usePickFolder();
  const dataFolderBackups =
    here && dataFolderPath ? dataFolderBackupsFolder(here.system, dataFolderPath, null) : null;
  return (
    <SettingsFormGrid>
      <p className="text-xs leading-relaxed text-on-surface-variant">
        {t("modal.app_settings.section.backup_folders_intro")}
      </p>
      <FolderList
        label={t("modal.app_settings.section.backup_folders")}
        policy={APP_BACKUP_LIST}
        groups={settings.devices}
        saved={saved.devices}
        here={here}
        fixed={[
          {
            choice: "default",
            title: t("folder_list.choice.default"),
            description: t("modal.vault_settings.field.backup.folder_data_desc"),
            folder: dataFolderBackups,
          },
        ]}
        fixedFolders={here ? fixedBackupFolders(here.system, dataFolderPath) : []}
        renderStatus={list.renderStatus}
        rowState={list.rowState}
        nameOf={list.nameOf}
        onCheckAgain={list.checkAgain}
        session={list.session}
        used={list.used}
        leads={list.leads}
        pickFolder={pickFolder}
        onChange={(devices) => onChange({ devices })}
      />
    </SettingsFormGrid>
  );
}

interface AppSettingsUnlockedFoldersSectionProps extends SectionPatchProps<"unlocked_folders"> {
  driver: UnlockedFolderDriver;
  /** As loaded: a row loaded as it is keeps its path unchecked. */
  saved: AppSettings["unlocked_folders"];
  here: HereDevice | null;
  /** The data folder in use: Beside the data folder is in it. */
  dataFolderPath: string | null;
  /** Why this device's group cannot change now (a vault is open); `null` when it can. */
  lockedHint?: string | null;
}

/**
 * Where open vaults' files appear on this device for every vault that follows
 * the app's list, and whether encrypted vaults get a folder at all.
 */
export function AppSettingsUnlockedFoldersSection({
  driver,
  settings,
  onChange,
  saved,
  here,
  dataFolderPath,
  lockedHint = null,
}: AppSettingsUnlockedFoldersSectionProps) {
  const { t } = useTranslation();
  const list = useListOnScreen({
    list: "unlocked_folder",
    groups: settings.devices,
    saved: saved.devices,
    policy: APP_UNLOCKED_LIST,
    here,
    vaultId: null,
    user: settings.when_encrypted ? "any" : "plain",
  });
  const pickFolder = usePickFolder();
  const phone = here ? isPhoneSystem(here.system) : false;
  const encryptedGroup = useId();
  const beside = dataFolderPath && here ? besideFolder(here.system, dataFolderPath) : null;
  return (
    <SettingsFormGrid>
      <SettingsField
        label={t("modal.app_settings.field.unlocked_folders.when_encrypted")}
        hint={t(
          phone
            ? "modal.vault_settings.field.unlocked_folder.phone"
            : "modal.app_settings.field.unlocked_folders.when_encrypted_help",
        )}
        disabled={phone}
      >
        <div
          role="radiogroup"
          aria-label={t("modal.app_settings.field.unlocked_folders.when_encrypted")}
          className="grid gap-2"
        >
          {(["on", "off"] as const).map((value) => (
            <PolicyRadioOption
              key={value}
              groupName={encryptedGroup}
              value={value}
              checked={settings.when_encrypted === (value === "on")}
              // On wants folders their driver cannot give yet.
              attention={value === "on" && driver.missing}
              disabled={phone || !driver.known || driver.busy}
              title={t(`modal.vault_settings.option.unlocked_folder.when_encrypted.${value}`)}
              description={t(
                `modal.vault_settings.option.unlocked_folder.when_encrypted.${value}_app_desc`,
              )}
              onSelect={() => onChange({ when_encrypted: value === "on" })}
              footer={driverNotice(driver, value === "on", settings.when_encrypted)}
            />
          ))}
        </div>
      </SettingsField>
      <SettingsField
        label={t("modal.app_settings.field.unlocked_folders.list")}
        hint={t("modal.app_settings.field.unlocked_folders.list_help")}
      >
        <FolderList
          label={t("modal.app_settings.field.unlocked_folders.list")}
          policy={APP_UNLOCKED_LIST}
          groups={settings.devices}
          saved={saved.devices}
          here={here}
          lockedHint={lockedHint}
          missing={
            encryptedFolderUnchosen(settings, null, here)
              ? t("modal.app_settings.field.unlocked_folders.unchosen")
              : null
          }
          fixed={[
            {
              choice: "beside_data_folder",
              title: t("folder_list.choice.beside_data_folder"),
              description: t("modal.app_settings.field.unlocked_folders.beside_desc"),
              folder: beside,
            },
          ]}
          fixedFolders={here ? appUnlockedFixedFolders(here.system, dataFolderPath) : []}
          renderStatus={list.renderStatus}
          rowState={list.rowState}
          nameOf={list.nameOf}
          onCheckAgain={list.checkAgain}
          session={list.session}
          used={list.used}
          leads={list.leads}
          usedBadge="next_unlock"
          pickFolder={pickFolder}
          onChange={(devices) => onChange({ devices })}
        />
      </SettingsField>
    </SettingsFormGrid>
  );
}
