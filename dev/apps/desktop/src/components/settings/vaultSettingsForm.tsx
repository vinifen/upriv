import { useCallback, useEffect, useId, useRef, type ReactNode } from "react";
import { Select, SwitchRow } from "@/components/ui";
import {
  AUTO_CLOSE_WHEN_BUSY,
  CLIPBOARD_CLEAR_MINUTES_MAX,
  CLIPBOARD_CLEAR_MINUTES_MIN,
  COMPRESSION_PRESETS,
  ENCRYPTED_FOLDER_SWITCHES,
  POLICY_RADIO_BADGE_I18N,
  APP_BACKUP_LIST,
  APP_UNLOCKED_LIST,
  VAULT_BACKUP_LIST,
  VAULT_UNLOCKED_LIST,
  policyRadioBadgeList,
  IDLE_AUTO_CLOSE_MINUTES_MAX,
  IDLE_AUTO_CLOSE_MINUTES_MIN,
  VAULT_DISPLAY_NAME_MAX_LENGTH,
  besideFolder,
  dataFolderBackupsFolder,
  encryptedFolderOn,
  encryptedFolderUnchosen,
  fixedBackupFolders,
  folderStatusLine,
  inheritedUse,
  isPhoneSystem,
  type AppBackupFolders,
  type AppUnlockedFolders,
  type CompressionPreset,
  type DeviceGroups,
  type ErrorMessage,
  type FolderRow,
  type HereDevice,
  type InheritedUse,
  type PolicyRadioBadge,
  type VaultBackupChoice,
  type VaultEditHold,
  type VaultGroup,
  type VaultSettings,
  groupsForAssignmentPicker,
  groupAssignmentClearOption,
  requireVaultEditLockedI18nKey,
  liveDisplayNameError,
  displayNameErrorMessage,
} from "@upriv/shared";
import {
  useDataFolderPath,
  useFolderListUse,
  type OtherBackups,
  type UseFolderListUseOptions,
} from "@upriv/shared/react";
import { FolderList, StatusLine, type FixedChoiceOption } from "@/components/folder-list";
import { useOptionalPasswordSettings } from "@/features/app/settings";
import { useTranslation } from "@/i18n";
import { useFolderListService, useDataFolderService } from "@/platform/services";
import { IntegerInput } from "./IntegerInput";
import { driverNotice, type UnlockedFolderDriver } from "./unlockedFolderDriver";

export const settingsControlClass =
  "w-full rounded-lg border-0 bg-surface-container-highest px-2.5 py-2 text-sm text-on-surface outline-none ring-0 focus:ring-2 focus:ring-accent/40 disabled:cursor-not-allowed disabled:opacity-60 sm:px-3 sm:py-2.5";

interface SettingsFieldProps {
  label: string;
  labelAction?: ReactNode;
  hint?: string;
  htmlFor?: string;
  disabled?: boolean;
  children: ReactNode;
}

export function SettingsField({
  label,
  labelAction,
  hint,
  htmlFor,
  disabled = false,
  children,
}: SettingsFieldProps) {
  const labelNode = (
    <label
      htmlFor={htmlFor}
      className={[
        "block text-sm font-medium",
        disabled ? "text-on-surface-variant opacity-60" : "text-on-surface",
      ].join(" ")}
    >
      {label}
    </label>
  );

  return (
    <div className="min-w-0 space-y-1.5">
      {labelAction ? (
        <div className="flex items-center justify-between gap-2">
          {labelNode}
          {labelAction}
        </div>
      ) : (
        labelNode
      )}
      {hint ? (
        <p
          className={[
            "text-xs leading-relaxed [overflow-wrap:anywhere]",
            disabled ? "text-on-surface-variant opacity-60" : "text-on-surface-variant",
          ].join(" ")}
        >
          {hint}
        </p>
      ) : null}
      {children}
    </div>
  );
}

interface SettingsFormGridProps {
  children: ReactNode;
}

export function SettingsFormGrid({ children }: SettingsFormGridProps) {
  return <div className="space-y-3 sm:space-y-4">{children}</div>;
}

/** What is wrong with a field, as its message says it. */
export function FieldProblem({ problem }: { problem: ErrorMessage | null }) {
  const { t } = useTranslation();
  if (!problem) return null;
  return (
    <p role="alert" aria-live="polite" className="text-xs text-on-error-container">
      {t(problem.key, problem.params)}
    </p>
  );
}

/** What the name of a group breaks while it is typed. */
export function DisplayNameFieldError({
  name,
  allowEmpty = false,
}: {
  name: string;
  allowEmpty?: boolean;
}) {
  const code = liveDisplayNameError(name, { allowEmpty });
  return <FieldProblem problem={code && displayNameErrorMessage(code)} />;
}

type VaultListSettings = Pick<VaultSettings["vault"], "order" | "hidden">;

/** The vault's place in the list: vault settings and the create wizard. */
export function VaultListFields({
  settings,
  onChange,
  hiddenLockedHint = null,
}: {
  settings: VaultListSettings;
  onChange: (patch: Partial<VaultListSettings>) => void;
  /** Why Hide this vault cannot change now; `null` when it can. */
  hiddenLockedHint?: string | null;
}) {
  const { t } = useTranslation();
  const orderId = useId();
  const hiddenId = useId();
  return (
    <SettingsFormGrid>
      <SettingsField
        label={t("modal.vault_settings.field.vault.order")}
        hint={t("modal.vault_settings.field.vault.order_help")}
        htmlFor={orderId}
      >
        <IntegerInput
          id={orderId}
          min={0}
          value={settings.order}
          onChange={(order) => onChange({ order })}
          className={[settingsControlClass, "font-mono tabular-nums"].join(" ")}
        />
      </SettingsField>
      <SwitchRow
        id={hiddenId}
        checked={settings.hidden}
        onChange={(hidden) => onChange({ hidden })}
        disabled={hiddenLockedHint !== null}
        label={t("modal.vault_settings.field.vault.hidden")}
        hint={hiddenLockedHint ?? t("modal.vault_settings.field.vault.hidden_help")}
      />
    </SettingsFormGrid>
  );
}

/** What the vault's file manager asks before: vault settings and the create wizard. */
export function VaultFileManagerFields({
  fileManager,
  onFileManagerChange,
}: {
  fileManager: VaultSettings["file_manager"];
  onFileManagerChange: (patch: Partial<VaultSettings["file_manager"]>) => void;
}) {
  const { t } = useTranslation();
  const confirmDeleteId = useId();
  return (
    <SettingsFormGrid>
      <SwitchRow
        id={confirmDeleteId}
        checked={fileManager.confirm_delete}
        onChange={(confirm_delete) => onFileManagerChange({ confirm_delete })}
        label={t("modal.vault_settings.field.file_manager.confirm_delete")}
        hint={t("modal.vault_settings.field.file_manager.confirm_delete_help")}
      />
      <SwitchRow
        id={confirmDeleteId + "-links"}
        checked={fileManager.confirm_suspicious_links}
        onChange={(confirm_suspicious_links) => onFileManagerChange({ confirm_suspicious_links })}
        label={t("modal.vault_settings.field.file_manager.confirm_suspicious_links")}
        hint={t("modal.vault_settings.field.file_manager.confirm_suspicious_links_help")}
      />
    </SettingsFormGrid>
  );
}

interface VaultSettingsVaultSectionProps {
  settings: VaultSettings["vault"];
  onChange: (patch: Partial<VaultSettings["vault"]>) => void;
  hiddenLocked?: boolean;
  /** `vault.display_name` requires closed or recovery. */
  displayNameLocked?: boolean;
  /** What stops the vault from taking the typed name. */
  displayNameProblem?: ErrorMessage | null;
  /** The backups that a new name leaves behind unless the person takes them. */
  otherBackups: OtherBackups;
  /** Work beside the vault's status that locks fields (`vaultEditHold`). */
  editHold?: VaultEditHold;
  fileManager: VaultSettings["file_manager"];
  onFileManagerChange: (patch: Partial<VaultSettings["file_manager"]>) => void;
}

export function VaultSettingsVaultSection({
  settings,
  onChange,
  hiddenLocked = false,
  displayNameLocked = false,
  displayNameProblem = null,
  otherBackups,
  editHold,
  fileManager,
  onFileManagerChange,
}: VaultSettingsVaultSectionProps) {
  const { t } = useTranslation();
  const displayNameId = useId();

  return (
    <SettingsFormGrid>
      <SettingsField
        label={t("modal.vault_settings.field.vault.display_name")}
        htmlFor={displayNameId}
        disabled={displayNameLocked}
        hint={
          displayNameLocked
            ? t(requireVaultEditLockedI18nKey("vault.display_name", editHold))
            : t("modal.vault_settings.field.vault.display_name_help")
        }
      >
        <input
          id={displayNameId}
          type="text"
          value={settings.display_name}
          maxLength={VAULT_DISPLAY_NAME_MAX_LENGTH}
          disabled={displayNameLocked}
          autoComplete="off"
          spellCheck={false}
          aria-invalid={!displayNameLocked && displayNameProblem ? true : undefined}
          onChange={(e) => onChange({ display_name: e.target.value })}
          className={settingsControlClass}
        />
        {displayNameLocked ? null : <FieldProblem problem={displayNameProblem} />}
      </SettingsField>
      {otherBackups.folders.length > 0 ? (
        <div className="space-y-1.5">
          {otherBackups.folders.map(({ folder, count }) => (
            <p
              key={folder}
              className="text-xs leading-relaxed text-on-surface-variant [overflow-wrap:anywhere]"
            >
              {count === 1
                ? t("modal.vault_settings.field.vault.others_one", { folder })
                : t("modal.vault_settings.field.vault.others", { folder, count })}
            </p>
          ))}
          <SwitchRow
            id={`${displayNameId}-others`}
            checked={otherBackups.taken}
            onChange={otherBackups.setTaken}
            label={t("modal.vault_settings.field.vault.take_others")}
            hint={t("modal.vault_settings.field.vault.take_others_help")}
          />
        </div>
      ) : null}
      {settings.id ? (
        <SettingsField
          label={t("modal.vault_settings.field.vault.id")}
          hint={t("modal.vault_settings.field.vault.id_help")}
        >
          <p className="select-all break-all rounded-lg border border-outline-variant/20 bg-surface-container px-3 py-2 font-mono text-xs text-on-surface-variant">
            {settings.id}
          </p>
        </SettingsField>
      ) : null}
      <VaultListFields
        settings={{ order: settings.order, hidden: settings.hidden || hiddenLocked }}
        onChange={onChange}
        hiddenLockedHint={
          hiddenLocked ? t("modal.vault_settings.field.vault.hidden_locked_by_group") : null
        }
      />
      <VaultFileManagerFields fileManager={fileManager} onFileManagerChange={onFileManagerChange} />
    </SettingsFormGrid>
  );
}

interface SectionPatchProps<S extends keyof VaultSettings> {
  settings: VaultSettings[S];
  onChange: (patch: Partial<VaultSettings[S]>) => void;
}

interface VaultSettingsStorageSectionProps extends SectionPatchProps<"storage"> {
  /** The choice takes no input: a copied store's value, or a change that runs. */
  disabled?: boolean;
  /** Why the choice cannot change, above the options. */
  disabledLine?: string | null;
  /** Under the plain-text option: where its files would be written on this device. */
  plainNote?: ReactNode;
  /** Between the intro and the options: the Storage screen's password. */
  aboveChoice?: ReactNode;
}

/**
 * The storage value's two options, in the create wizard and on the Storage
 * screen. "Only files I choose" and the folder note sit in the plain-text
 * option's footer, shown always and dimmed until that option is chosen.
 */
export function VaultSettingsStorageSection({
  settings,
  onChange,
  disabled = false,
  disabledLine = null,
  plainNote,
  aboveChoice,
}: VaultSettingsStorageSectionProps) {
  const { t } = useTranslation();
  const storageModeGroup = useId();

  return (
    <SettingsFormGrid>
      <p className="text-xs leading-relaxed text-on-surface-variant">{t("modal.storage.intro")}</p>
      {aboveChoice}

      <SettingsField
        label={t("modal.storage.field.mode")}
        hint={t("modal.storage.field.mode_help")}
      >
        {disabledLine ? (
          <p className="text-xs leading-relaxed text-on-surface-variant">{disabledLine}</p>
        ) : null}
        <div role="radiogroup" aria-label={t("modal.storage.field.mode")} className="grid gap-2">
          <PolicyRadioOption
            groupName={storageModeGroup}
            value="encrypted"
            checked={settings.mode === "encrypted"}
            disabled={disabled}
            title={t("modal.storage.option.encrypted")}
            description={t("modal.storage.option.encrypted_desc")}
            badge="recommended"
            onSelect={() => onChange({ mode: "encrypted" })}
          />
          <PolicyRadioOption
            groupName={storageModeGroup}
            value="plain_text"
            checked={settings.mode === "plain_text"}
            disabled={disabled}
            title={t("modal.storage.option.plain_text")}
            description={t("modal.storage.option.plain_text_desc")}
            badge="not-recommended"
            tone="less-secure"
            footer={
              <div className="space-y-2">
                <SwitchRow
                  checked={settings.plain_files === "chosen"}
                  disabled={disabled}
                  onChange={(chosen) => onChange({ plain_files: chosen ? "chosen" : "whole" })}
                  label={t("modal.storage.field.plain_files")}
                  hint={t("modal.storage.field.plain_files_help")}
                />
                {plainNote}
              </div>
            }
            onSelect={() => onChange({ mode: "plain_text" })}
          />
        </div>
      </SettingsField>
      {settings.mode === "encrypted" ? (
        <p className="text-xs leading-relaxed text-on-surface-variant">
          {t("warning.encrypted_ram")}
        </p>
      ) : null}
      {settings.mode === "plain_text" ? (
        <p className="text-xs leading-relaxed text-on-surface-variant">{t("warning.plain_text")}</p>
      ) : null}
    </SettingsFormGrid>
  );
}

/**
 * An unlocked folder or backup list as this device sees it now
 * (`useFolderListUse`), with what its `FolderList` shows of it: each row's
 * status line.
 */
export function useListOnScreen<F extends string, A extends string = never>(
  options: Omit<UseFolderListUseOptions<F, A>, "service">,
) {
  const { t } = useTranslation();
  const service = useFolderListService();
  const use = useFolderListUse({ ...options, service });
  return {
    ...use,
    renderStatus: (path: string) => {
      const status = use.statusOf(path);
      // A check that could not run leaves the row with no status line.
      return status === undefined ? null : (
        <StatusLine line={folderStatusLine(status, options.list, t)} />
      );
    },
  };
}

/** As App settings in a vault's list: the app's first folder, and the one in use behind it. */
function inheritOption(
  title: string,
  { description, now, folder }: InheritedUse,
): FixedChoiceOption<"inherit"> {
  return {
    choice: "inherit",
    title,
    description,
    folder,
    status: now ? <StatusLine line={{ tone: "ok", text: now }} /> : null,
  };
}

/** Where the folder picker of a list starts on this computer. */
export function usePickFolder() {
  const { t } = useTranslation();
  const dataFolder = useDataFolderService();
  return useCallback(
    (start: string | null) => dataFolder.pickFolder(start, t("folder_list.action.browse")),
    [t, dataFolder],
  );
}

/**
 * The folders the fixed choices stand for on this device: Beside the data
 * folder, and where the Data folder choice keeps `vaultId`'s backups (every
 * vault's, for `null`), with the folders no backup row may repeat. `null`
 * until the data folder in use answers.
 */
function useFixedFolders(here: HereDevice | null, vaultId: string | null) {
  const dataFolderPath = useDataFolderPath(useDataFolderService(), useTranslation().locale);
  if (!here || !dataFolderPath) return { beside: null, dataFolderBackups: null, noBackupRow: [] };
  return {
    beside: besideFolder(here.system, dataFolderPath),
    dataFolderBackups: dataFolderBackupsFolder(here.system, dataFolderPath, vaultId),
    noBackupRow: fixedBackupFolders(here.system, dataFolderPath),
  };
}

interface VaultSettingsUnlockedFolderSectionProps extends SectionPatchProps<"unlocked_folder"> {
  driver: UnlockedFolderDriver;
  /** As loaded; an empty list for a vault being created. */
  saved: VaultSettings["unlocked_folder"];
  here: HereDevice | null;
  /** The vault's id; `null` while it is being created. */
  vaultId: string | null;
  /** The app's unlocked folders: what As App settings means here. */
  appUnlocked: AppUnlockedFolders;
  /** A plain-text vault writes its files there: its switch shows, unavailable. */
  plaintext: boolean;
  /** Why this device's group cannot change now (`unlocked_folder` gate); `null` when it can. */
  lockedHint?: string | null;
  /** Why `confirm_changes` cannot change now (its gate: open only); `null` when it can. */
  confirmLockedHint?: string | null;
  /**
   * The list says when the vault should get a folder and none is chosen on
   * this device. The create wizard reports that as its step's error instead.
   */
  showUnchosen?: boolean;
}

/**
 * The vault's unlocked folder: the encrypted switch for every device, and
 * the vault's own list of folders on this device.
 */
export function VaultSettingsUnlockedFolderSection({
  driver,
  settings,
  onChange,
  saved,
  here,
  vaultId,
  appUnlocked,
  plaintext,
  lockedHint = null,
  confirmLockedHint = null,
  showUnchosen = true,
}: VaultSettingsUnlockedFolderSectionProps) {
  const { t } = useTranslation();
  const switchGroup = useId();
  const folderWanted = !plaintext && encryptedFolderOn(appUnlocked, settings);
  const list = useListOnScreen({
    list: "unlocked_folder",
    groups: settings.devices,
    saved: saved.devices,
    policy: VAULT_UNLOCKED_LIST,
    here,
    vaultId,
    user: plaintext ? "plain" : "encrypted",
    app: { groups: appUnlocked.devices, policy: APP_UNLOCKED_LIST },
  });
  const pickFolder = usePickFolder();
  const phone = here ? isPhoneSystem(here.system) : false;
  const hereId = here?.id ?? null;
  // Core keeps a saved row while a vault is open in its folder: it may not
  // go or change its path then.
  const savedRows = hereId ? (saved.devices[hereId]?.rows ?? []) : [];
  const rowInUse = (row: FolderRow) =>
    savedRows.some((old) => old.number === row.number && old.path.trim() === row.path.trim()) &&
    list.openIn(row.path).length > 0;
  const folders = useFixedFolders(here, vaultId);
  const inherited = inheritedUse(
    { groups: list.appGroups, policy: APP_UNLOCKED_LIST, used: list.appUsed },
    hereId,
    () => folders.beside,
    t,
  );
  const inheritState = t(
    appUnlocked.when_encrypted
      ? "modal.vault_settings.option.unlocked_folder.when_encrypted.on"
      : "modal.vault_settings.option.unlocked_folder.when_encrypted.off",
  );

  const unchosen =
    showUnchosen && !plaintext && encryptedFolderUnchosen(appUnlocked, settings, here);

  return (
    <SettingsFormGrid>
      <SettingsField
        label={t("modal.vault_settings.field.unlocked_folder.when_encrypted")}
        hint={t(
          plaintext
            ? "modal.vault_settings.field.unlocked_folder.plain"
            : phone
              ? "modal.vault_settings.field.unlocked_folder.phone"
              : "modal.vault_settings.field.unlocked_folder.when_encrypted_help",
        )}
        disabled={plaintext || phone}
      >
        <div
          role="radiogroup"
          aria-label={t("modal.vault_settings.field.unlocked_folder.when_encrypted")}
          className="grid gap-2"
        >
          {ENCRYPTED_FOLDER_SWITCHES.map((value) => (
            <PolicyRadioOption
              key={value}
              groupName={switchGroup}
              value={value}
              checked={settings.when_encrypted === value}
              // The chosen option wants a folder its driver cannot give yet.
              attention={folderWanted && driver.missing}
              disabled={plaintext || phone || !driver.known || driver.busy || lockedHint !== null}
              title={t(`modal.vault_settings.option.unlocked_folder.when_encrypted.${value}`, {
                state: inheritState,
              })}
              description={t(
                `modal.vault_settings.option.unlocked_folder.when_encrypted.${value}_desc`,
              )}
              onSelect={() => onChange({ when_encrypted: value })}
              footer={driverNotice(
                driver,
                !plaintext &&
                  encryptedFolderOn(appUnlocked, { ...settings, when_encrypted: value }),
                settings.when_encrypted === value,
              )}
            />
          ))}
        </div>
      </SettingsField>
      <SettingsField
        label={t("modal.vault_settings.field.unlocked_folder.list")}
        hint={t(
          plaintext
            ? "modal.vault_settings.field.unlocked_folder.list_help_plain"
            : "modal.vault_settings.field.unlocked_folder.list_help",
        )}
      >
        <FolderList
          label={t("modal.vault_settings.field.unlocked_folder.list")}
          policy={VAULT_UNLOCKED_LIST}
          groups={settings.devices}
          saved={saved.devices}
          here={here}
          lockedHint={lockedHint}
          missing={unchosen ? t("modal.vault_settings.field.unlocked_folder.unchosen") : null}
          fixed={[inheritOption(t("folder_list.choice.inherit"), inherited)]}
          renderStatus={list.renderStatus}
          rowState={list.rowState}
          nameOf={list.nameOf}
          onCheckAgain={list.checkAgain}
          // A vault whose folder is off uses none of them.
          sessionOnly={list.sessionOnly}
          pendingSession={list.pendingSession}
          sessionFailed={list.sessionFailed}
          onReorder={list.preserveSession}
          onSession={list.selectSession}
          used={plaintext || folderWanted ? list.used : null}
          leads={plaintext || folderWanted ? list.leads : null}
          usedBadge="next_unlock"
          rowInUse={rowInUse}
          // A vault being created has nothing saved yet.
          markUnsaved={vaultId !== null}
          pickFolder={pickFolder}
          onChange={(devices) => onChange({ devices })}
        />
      </SettingsField>
      {vaultId !== null ? (
        <SwitchRow
          checked={settings.confirm_changes}
          disabled={confirmLockedHint !== null}
          onChange={(confirm_changes) => onChange({ confirm_changes })}
          label={t("modal.vault_settings.field.unlocked_folder.confirm_changes")}
          hint={
            confirmLockedHint
              ? confirmLockedHint
              : t("modal.vault_settings.field.unlocked_folder.confirm_changes_help")
          }
        />
      ) : null}
    </SettingsFormGrid>
  );
}

interface VaultSettingsCloseSectionProps {
  autoClose: VaultSettings["auto_close"];
  onAutoCloseChange: (patch: Partial<VaultSettings["auto_close"]>) => void;
}

export function VaultSettingsCloseSection({
  autoClose,
  onAutoCloseChange,
}: VaultSettingsCloseSectionProps) {
  const { t } = useTranslation();
  const enabledId = useId();
  const idleId = useId();
  const whenBusyGroup = useId();

  return (
    <SettingsFormGrid>
      <SwitchRow
        id={enabledId}
        checked={autoClose.enabled}
        onChange={(enabled) => onAutoCloseChange({ enabled })}
        label={t("modal.vault_settings.field.auto_close.enabled")}
      />
      <SettingsField
        label={t("modal.vault_settings.field.auto_close.when_busy")}
        hint={t("modal.vault_settings.field.auto_close.when_busy_help")}
        disabled={!autoClose.enabled}
      >
        <div
          role="radiogroup"
          aria-label={t("modal.vault_settings.field.auto_close.when_busy")}
          className="grid gap-2"
        >
          {AUTO_CLOSE_WHEN_BUSY.map((value) => (
            <PolicyRadioOption
              key={value}
              groupName={whenBusyGroup}
              value={value}
              checked={autoClose.when_busy === value}
              disabled={!autoClose.enabled}
              title={t(`modal.vault_settings.field.auto_close.when_busy.${value}`)}
              description={t(`modal.vault_settings.field.auto_close.when_busy.${value}_desc`)}
              onSelect={() => onAutoCloseChange({ when_busy: value })}
            />
          ))}
        </div>
      </SettingsField>
      <SettingsField
        label={t("modal.vault_settings.field.auto_close.idle_minutes")}
        hint={t("modal.vault_settings.field.auto_close.idle_minutes_help")}
        htmlFor={idleId}
        disabled={!autoClose.enabled}
      >
        <IntegerInput
          id={idleId}
          min={IDLE_AUTO_CLOSE_MINUTES_MIN}
          max={IDLE_AUTO_CLOSE_MINUTES_MAX}
          value={autoClose.idle_minutes}
          disabled={!autoClose.enabled}
          onChange={(idle_minutes) => onAutoCloseChange({ idle_minutes })}
          className={[settingsControlClass, "font-mono tabular-nums"].join(" ")}
        />
      </SettingsField>
    </SettingsFormGrid>
  );
}

interface VaultSettingsClipboardSectionProps {
  clipboard: VaultSettings["clipboard"];
  onClipboardChange: (patch: Partial<VaultSettings["clipboard"]>) => void;
}

export function VaultSettingsClipboardSection({
  clipboard,
  onClipboardChange,
}: VaultSettingsClipboardSectionProps) {
  const { t } = useTranslation();
  const passwordSettings = useOptionalPasswordSettings();
  const enabledId = useId();
  const minutesId = useId();

  return (
    <SettingsFormGrid>
      <SwitchRow
        id={enabledId}
        checked={clipboard.enabled}
        onChange={(enabled) => onClipboardChange({ enabled })}
        label={t("modal.vault_settings.field.clipboard.enabled")}
        hint={t("modal.vault_settings.field.clipboard.enabled_help", {
          seconds: String(passwordSettings.clipboard_clear_seconds),
        })}
      />
      <SettingsField
        label={t("modal.vault_settings.field.clipboard.clear_minutes")}
        hint={t("modal.vault_settings.field.clipboard.clear_minutes_help")}
        htmlFor={minutesId}
        disabled={!clipboard.enabled}
      >
        <IntegerInput
          id={minutesId}
          min={CLIPBOARD_CLEAR_MINUTES_MIN}
          max={CLIPBOARD_CLEAR_MINUTES_MAX}
          value={clipboard.clear_minutes}
          disabled={!clipboard.enabled}
          onChange={(clear_minutes) => onClipboardChange({ clear_minutes })}
          className={[settingsControlClass, "font-mono tabular-nums"].join(" ")}
        />
      </SettingsField>
      <p className="text-xs leading-relaxed text-on-surface-variant">
        {t("modal.vault_settings.field.clipboard.limitations")}
      </p>
    </SettingsFormGrid>
  );
}

interface VaultSettingsBackupSectionProps extends SectionPatchProps<"backup"> {
  /** As loaded; an empty list for a vault being created. */
  saved: DeviceGroups<VaultBackupChoice>;
  here: HereDevice | null;
  /** The vault's id; `null` while it is being created. */
  vaultId: string | null;
  /** The app's backup folders: what As App settings means here. */
  appBackups: AppBackupFolders;
}

export function VaultSettingsBackupSection({
  settings,
  onChange,
  saved,
  here,
  vaultId,
  appBackups,
}: VaultSettingsBackupSectionProps) {
  const { t } = useTranslation();
  const whenGroup = useId();
  const retentionGroup = useId();
  const keepId = useId();
  const enabledId = useId();
  const keepCurrentId = useId();
  const list = useListOnScreen({
    list: "backup_folder",
    groups: settings.devices,
    saved,
    policy: VAULT_BACKUP_LIST,
    here,
    vaultId,
    app: { groups: appBackups.devices, policy: APP_BACKUP_LIST },
  });
  const pickFolder = usePickFolder();
  const folders = useFixedFolders(here, vaultId);
  const inherited = inheritedUse(
    { groups: list.appGroups, policy: APP_BACKUP_LIST, used: list.appUsed },
    here?.id ?? null,
    () => folders.dataFolderBackups,
    t,
  );

  return (
    <SettingsFormGrid>
      <SwitchRow
        id={enabledId}
        checked={settings.enabled}
        onChange={(enabled) => onChange({ enabled })}
        label={t("modal.vault_settings.field.backup.enabled")}
      />
      <SettingsField
        label={t("modal.vault_settings.field.backup.when")}
        disabled={!settings.enabled}
      >
        <div
          role="radiogroup"
          aria-label={t("modal.vault_settings.field.backup.when")}
          className="grid gap-2"
        >
          <PolicyRadioOption
            groupName={whenGroup}
            value="changed"
            checked={settings.skip_unchanged}
            disabled={!settings.enabled}
            title={t("modal.vault_settings.option.backup.changed")}
            description={t("modal.vault_settings.option.backup.changed_desc")}
            onSelect={() => onChange({ skip_unchanged: true })}
            footer={
              <SwitchRow
                id={keepCurrentId}
                checked={settings.keep_current}
                disabled={!settings.enabled}
                onChange={(keep_current) => onChange({ keep_current })}
                label={t("modal.vault_settings.field.backup.keep_current")}
                hint={t("modal.vault_settings.field.backup.keep_current_help")}
              />
            }
          />
          <PolicyRadioOption
            groupName={whenGroup}
            value="every_close"
            checked={!settings.skip_unchanged}
            disabled={!settings.enabled}
            title={t("modal.vault_settings.option.backup.every_lock")}
            description={t("modal.vault_settings.option.backup.every_lock_desc")}
            onSelect={() => onChange({ skip_unchanged: false })}
          />
        </div>
      </SettingsField>
      <SettingsField
        label={t("modal.vault_settings.field.backup.retention")}
        disabled={!settings.enabled}
      >
        <div
          role="radiogroup"
          aria-label={t("modal.vault_settings.field.backup.retention")}
          className="grid gap-2"
        >
          <PolicyRadioOption
            groupName={retentionGroup}
            value="keep_last"
            checked={settings.retention === "keep_last"}
            disabled={!settings.enabled}
            title={t("modal.vault_settings.option.backup.keep_last")}
            description={t("modal.vault_settings.option.backup.keep_last_desc")}
            onSelect={() => onChange({ retention: "keep_last" })}
            footer={
              <SettingsField
                label={t("modal.vault_settings.field.backup.keep_last")}
                htmlFor={keepId}
              >
                <IntegerInput
                  id={keepId}
                  min={1}
                  max={99}
                  value={settings.keep_last}
                  disabled={!settings.enabled}
                  onChange={(keep_last) => onChange({ keep_last })}
                  className={[settingsControlClass, "font-mono tabular-nums"].join(" ")}
                />
              </SettingsField>
            }
          />
          <PolicyRadioOption
            groupName={retentionGroup}
            value="keep_all"
            checked={settings.retention === "keep_all"}
            disabled={!settings.enabled}
            title={t("modal.vault_settings.option.backup.keep_all")}
            description={t("modal.vault_settings.option.backup.keep_all_desc")}
            onSelect={() => onChange({ retention: "keep_all" })}
          />
        </div>
      </SettingsField>
      <SettingsField
        label={t("modal.vault_settings.field.backup.folder")}
        hint={t("modal.vault_settings.field.backup.folder_help")}
      >
        <FolderList
          label={t("modal.vault_settings.field.backup.folder")}
          policy={VAULT_BACKUP_LIST}
          groups={settings.devices}
          saved={saved}
          here={here}
          fixed={[
            inheritOption(t("folder_list.choice.inherit"), inherited),
            {
              choice: "default",
              title: t("folder_list.choice.default"),
              description: t("modal.vault_settings.field.backup.folder_data_desc"),
              folder: folders.dataFolderBackups,
            },
          ]}
          fixedFolders={folders.noBackupRow}
          renderStatus={list.renderStatus}
          rowState={list.rowState}
          nameOf={list.nameOf}
          onCheckAgain={list.checkAgain}
          sessionOnly={list.sessionOnly}
          pendingSession={list.pendingSession}
          sessionFailed={list.sessionFailed}
          onReorder={list.preserveSession}
          onSession={list.selectSession}
          used={list.used}
          leads={list.leads}
          markUnsaved={vaultId !== null}
          pickFolder={pickFolder}
          onChange={(devices) => onChange({ devices })}
        />
      </SettingsField>
    </SettingsFormGrid>
  );
}

interface VaultSettingsSevenZipSectionProps extends SectionPatchProps<"seven_zip"> {
  disabled?: boolean;
  /** The `.7z` has no password, so its names cannot be encrypted. */
  unencrypted?: boolean;
}

export function VaultSettingsSevenZipSection({
  settings,
  onChange,
  disabled = false,
  unencrypted = false,
}: VaultSettingsSevenZipSectionProps) {
  const { t } = useTranslation();
  const compressionId = useId();
  const encryptId = useId();
  const preset = settings.compression;

  const setPreset = (compression: CompressionPreset) => {
    onChange({ compression });
  };

  return (
    <SettingsFormGrid>
      <SettingsField
        label={t("modal.vault_settings.field.seven_zip.compression")}
        htmlFor={compressionId}
        hint={t("modal.vault_settings.field.seven_zip.compression_help")}
        disabled={disabled}
      >
        <Select
          id={compressionId}
          value={preset}
          disabled={disabled}
          aria-label={t("modal.vault_settings.field.seven_zip.compression")}
          options={COMPRESSION_PRESETS.map((value) => ({
            value,
            label: t(`modal.vault_settings.option.seven_zip.compression.${value}`),
          }))}
          onChange={setPreset}
        />
        <p
          className={[
            "text-xs leading-relaxed text-on-surface-variant",
            disabled ? "opacity-60" : "",
          ]
            .filter(Boolean)
            .join(" ")}
        >
          {t(`modal.vault_settings.option.seven_zip.compression.${preset}_desc`)}
        </p>
      </SettingsField>

      <SwitchRow
        id={encryptId}
        checked={settings.encrypt_file_names}
        onChange={(encrypt_file_names) => onChange({ encrypt_file_names })}
        disabled={disabled || unencrypted}
        label={t("modal.vault_settings.field.seven_zip.encrypt_file_names_label")}
        hint={t("modal.vault_settings.field.seven_zip.encrypt_file_names_help")}
      />
      {!disabled && !unencrypted && !settings.encrypt_file_names ? (
        <p className="text-xs leading-relaxed text-on-surface-variant">
          {t("modal.vault_settings.field.seven_zip.encrypt_file_names_off_warn")}
        </p>
      ) : null}
    </SettingsFormGrid>
  );
}

interface VaultSettingsGroupSectionProps {
  groups: readonly VaultGroup[];
  selectedGroupId: string;
  newGroupName: string;
  includeHidden?: boolean;
  /** The groups did not load: both fields stay off. */
  disabled?: boolean;
  /** Under the new group's name: when that group is made. */
  newNameHint: string;
  onSelectedGroupIdChange: (groupId: string) => void;
  onNewGroupNameChange: (name: string) => void;
}

export function VaultSettingsGroupSection({
  groups,
  selectedGroupId,
  newGroupName,
  includeHidden = false,
  disabled = false,
  newNameHint,
  onSelectedGroupIdChange,
  onNewGroupNameChange,
}: VaultSettingsGroupSectionProps) {
  const { t } = useTranslation();
  const nameId = useId();
  const creating = Boolean(newGroupName.trim());
  const pickerOff = disabled || creating;
  const pickerGroups = groupsForAssignmentPicker(groups, { includeHidden, selectedGroupId });
  const groupOptions = [
    groupAssignmentClearOption(creating ? "" : selectedGroupId, t),
    ...pickerGroups.map((group) => ({ value: group.id, label: group.displayName })),
  ];

  return (
    <SettingsFormGrid>
      <SettingsField label={t("vault.group.assignment.section")} disabled={pickerOff}>
        <Select
          value={creating ? "" : selectedGroupId}
          disabled={pickerOff}
          aria-label={t("vault.group.assignment.section")}
          options={groupOptions}
          onChange={onSelectedGroupIdChange}
        />
      </SettingsField>
      <SettingsField
        label={t("modal.vault_settings.field.group.new_name")}
        htmlFor={nameId}
        hint={newNameHint}
        disabled={disabled}
      >
        <input
          id={nameId}
          type="text"
          disabled={disabled}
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
    </SettingsFormGrid>
  );
}

const POLICY_RADIO_BADGE_CLASS: Record<PolicyRadioBadge, string> = {
  recommended:
    "rounded bg-[color-mix(in_srgb,var(--accent)_15%,transparent)] px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-on-surface",
  "more-secure":
    "rounded bg-[color-mix(in_srgb,var(--vault-status-open)_20%,transparent)] px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-vault-open",
  default:
    "rounded bg-[color-mix(in_srgb,var(--accent)_15%,transparent)] px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-on-surface",
  "less-secure":
    "rounded bg-[color-mix(in_srgb,var(--on-error-container)_15%,transparent)] px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-on-error-container",
  "not-recommended":
    "rounded bg-[color-mix(in_srgb,var(--on-error-container)_15%,transparent)] px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-on-error-container",
  insecure:
    "rounded bg-[color-mix(in_srgb,var(--on-error-container)_25%,transparent)] px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-on-error-container",
};

/** Card fill and hover per risk tone. `insecure` is the strongest: nothing is encrypted. */
const POLICY_RADIO_TONE_CLASS = {
  default: {
    card: "bg-surface-container",
    hover: "hover:bg-surface-container-highest/60",
  },
  "less-secure": {
    card: "bg-[color-mix(in_srgb,var(--error-container)_7%,var(--surface-container))]",
    hover: "hover:bg-[color-mix(in_srgb,var(--error-container)_11%,var(--surface-container))]",
  },
  insecure: {
    card: "bg-[color-mix(in_srgb,var(--error-container)_14%,var(--surface-container))]",
    hover: "hover:bg-[color-mix(in_srgb,var(--error-container)_20%,var(--surface-container))]",
  },
};

/** First editable text/number/password input inside a chosen option's footer. */
const PRIMARY_FOOTER_INPUT_SELECTOR =
  'input:not([type="radio"]):not([type="checkbox"]):not([type="hidden"]):not([type="file"]):not([type="button"]):not([type="submit"]):not([type="reset"]):not([readonly]):not(:disabled), textarea:not([readonly]):not(:disabled)';

interface PolicyRadioOptionProps {
  groupName: string;
  value: string;
  checked: boolean;
  title: string;
  /** Optional leading icon (sits before the title). */
  icon?: ReactNode;
  description?: string;
  disabled?: boolean;
  /** Gray, still selectable. The file manager folder inside can stay locked. */
  muted?: boolean;
  /** One badge, or several shown in this order. */
  badge?: PolicyRadioBadge | readonly PolicyRadioBadge[];
  tone?: keyof typeof POLICY_RADIO_TONE_CLASS;
  /**
   * Yellow/amber border while this option still needs its step (a folder not
   * set yet, a name that cannot be used). Overrides the accent or red border
   * when checked.
   */
  attention?: boolean;
  /**
   * The option's own controls under the description. Pass them whether or not
   * the option is chosen: they always show, disabled until it is.
   */
  footer?: ReactNode;
  onSelect: () => void;
}

export function PolicyRadioOption({
  groupName,
  value,
  checked,
  title,
  icon,
  description,
  disabled = false,
  muted = false,
  badge,
  tone = "default",
  attention = false,
  footer,
  onSelect,
}: PolicyRadioOptionProps) {
  const { t } = useTranslation();
  const inputId = useId();
  const footerRef = useRef<HTMLFieldSetElement>(null);
  const clickActivatedRef = useRef(false);
  const pendingFocusRef = useRef(false);
  const focusTimerRef = useRef<number | null>(null);
  const toneClass = POLICY_RADIO_TONE_CLASS[tone];
  const insecure = tone === "insecure";

  const focusPrimaryFooterInput = useCallback(() => {
    const target = footerRef.current?.querySelector<HTMLInputElement | HTMLTextAreaElement>(
      PRIMARY_FOOTER_INPUT_SELECTOR,
    );
    target?.focus();
  }, []);

  const scheduleFocusPrimaryInput = useCallback(() => {
    if (focusTimerRef.current !== null) window.clearTimeout(focusTimerRef.current);
    focusTimerRef.current = window.setTimeout(() => {
      focusTimerRef.current = null;
      focusPrimaryFooterInput();
    }, 0);
  }, [focusPrimaryFooterInput]);

  useEffect(() => {
    return () => {
      if (focusTimerRef.current !== null) window.clearTimeout(focusTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!checked || disabled) {
      pendingFocusRef.current = false;
      return;
    }
    if (!pendingFocusRef.current) return;
    pendingFocusRef.current = false;
    focusPrimaryFooterInput();
  }, [checked, disabled, focusPrimaryFooterInput]);

  const borderClass = checked
    ? attention
      ? "border-2 border-[var(--vault-status-recovery)]"
      : insecure
        ? "border-2 border-[var(--danger-border)]"
        : "border-2 border-[var(--accent)]"
    : insecure
      ? "border border-[var(--danger-border)]"
      : "border border-outline-variant";

  const radioClass =
    "mt-0.5 h-4 w-4 shrink-0 rounded-full border border-outline-variant accent-accent text-accent focus:ring-0 focus-visible:ring-0";

  return (
    <label
      htmlFor={inputId}
      className={[
        "block select-none rounded-xl p-2.5 transition-colors sm:p-3",
        disabled ? "cursor-not-allowed opacity-60" : "cursor-pointer",
        muted && !disabled ? "opacity-60" : "",
        toneClass.card,
        borderClass,
        !checked && !disabled ? toneClass.hover : "",
      ]
        .filter(Boolean)
        .join(" ")}
      onClickCapture={(event) => {
        if (disabled) return;
        const target = event.target instanceof Node ? event.target : null;
        if (checked && target && footerRef.current?.contains(target)) return;
        // Pointer clicks and Space dispatch a click before radio `onChange`;
        // ArrowUp/ArrowDown do not, keeping keyboard radio traversal intact.
        // Reset on a microtask because React dispatches radio `onChange` after
        // the `<label>` bubble `onClick` in the same event turn.
        clickActivatedRef.current = true;
        queueMicrotask(() => {
          clickActivatedRef.current = false;
        });
      }}
      onClick={() => {
        // The card is a label for the radio, so clicking an already-chosen card
        // focuses that radio right after this handler; defer until it has.
        if (!disabled && checked && footer) scheduleFocusPrimaryInput();
      }}
    >
      <span className="flex gap-2.5 sm:gap-3">
        <input
          id={inputId}
          type="radio"
          name={groupName}
          value={value}
          checked={checked}
          disabled={disabled}
          onChange={() => {
            const fromClick = clickActivatedRef.current;
            clickActivatedRef.current = false;
            if (disabled) return;
            if (footer && fromClick) pendingFocusRef.current = true;
            onSelect();
          }}
          className={radioClass}
        />
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-2">
            {icon ? (
              <span className="inline-flex shrink-0 text-on-surface-variant">{icon}</span>
            ) : null}
            <span className="text-sm font-medium leading-snug text-on-surface">{title}</span>
            {policyRadioBadgeList(badge).map((item) => (
              <span key={item} className={POLICY_RADIO_BADGE_CLASS[item]}>
                {t(POLICY_RADIO_BADGE_I18N[item])}
              </span>
            ))}
          </span>
          {description ? (
            <span className="mt-1.5 block whitespace-pre-line break-words text-xs leading-relaxed text-on-surface-variant">
              {description}
            </span>
          ) : null}
        </span>
      </span>
      {footer ? (
        // Always shown. Until the option is chosen every control in it is
        // disabled (the fieldset reaches keyboard focus too), and a click on
        // it falls through to the card, which chooses the option.
        <fieldset
          ref={footerRef}
          disabled={!checked}
          className={["mt-3 min-w-0 pl-6 sm:pl-7", checked ? "" : "pointer-events-none opacity-60"]
            .filter(Boolean)
            .join(" ")}
          onMouseDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
        >
          {footer}
        </fieldset>
      ) : null}
    </label>
  );
}
