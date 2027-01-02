import { useRef, type ReactNode } from "react";
import { StyleSheet, type TextInput, View } from "react-native";
import {
  AUTO_CLOSE_WHEN_BUSY,
  CLIPBOARD_CLEAR_MINUTES_MAX,
  CLIPBOARD_CLEAR_MINUTES_MIN,
  IDLE_AUTO_CLOSE_MINUTES_MAX,
  IDLE_AUTO_CLOSE_MINUTES_MIN,
  VAULT_DISPLAY_NAME_MAX_LENGTH,
  VAULT_SETTINGS_SECTIONS,
  type AppSettings,
  type DeviceGroups,
  type ErrorMessage,
  type HereDevice,
  type VaultBackupChoice,
  type VaultUnlockedChoice,
  type KdfChoice,
  type KdfCost,
  type PolicyRadioBadge,
  type StorageMode,
  type VaultEditHold,
  type VaultGroup,
  type VaultSettings,
  type VaultSettingsSectionId,
  groupsForAssignmentPicker,
  groupAssignmentClearOption,
  kdfChoiceFromCost,
  requireVaultEditLockedI18nKey,
} from "@upriv/shared";
import type { OtherBackups } from "@upriv/shared/react";
import { shownPath } from "@/components/folder-list";
import { useOptionalPasswordSettings } from "@/features/app/settings";
import { useTranslation, type I18nKey } from "@/i18n";
import { useTheme } from "@/theme";
import { radii, spacing } from "@/theme/tokens";
import { Select } from "@/components/ui";
import {
  IntegerInput,
  KdfCostFields,
  PolicyRadioOption,
  SettingsAccordionSection,
  VaultBackupFolderField,
  VaultSettingsPrivacySection,
  VaultUnlockedFolderSection,
} from "@/components/settings";
import {
  FieldHint,
  FieldLabel,
  RadioGroup,
  SwitchRow,
  ThemedInput,
  DisplayNameFieldError,
  FieldProblem,
} from "@/components/settings/settingsFields";
import { Text } from "@/components/ui/Text";

type PatchDraft = <S extends keyof VaultSettings>(
  section: S,
  patch: Partial<VaultSettings[S]>,
) => void;

const STORAGE_RADIOS: ReadonlyArray<{
  mode: StorageMode;
  badge?: PolicyRadioBadge;
  tone?: "default" | "less-secure";
}> = [
  { mode: "encrypted", badge: "recommended" },
  { mode: "plain_text", badge: "not-recommended", tone: "less-secure" },
];

const STORAGE_WARNING: Partial<Record<StorageMode, I18nKey>> = {
  encrypted: "warning.encrypted_ram",
  plain_text: "warning.plain_text",
};

interface VaultSettingsFormProps {
  draft: VaultSettings;
  patchDraft: PatchDraft;
  displayNameLocked?: boolean;
  /** What stops the vault from taking the typed name. */
  displayNameProblem?: ErrorMessage | null;
  /** The backups that a new name leaves behind unless the person takes them. */
  otherBackups: OtherBackups;
  /** Why this device's unlocked folder group cannot change now; `null` when it can. */
  unlockedLockedHint?: string | null;
  /** Why `confirm` cannot change now (only editable while the vault is open); `null` when it can. */
  unlockedConfirmLockedHint?: string | null;
  /** Work beside the vault's status that locks fields (`vaultEditHold`). */
  editHold?: VaultEditHold;
  /** What the folder lists need: the app's lists, the vault's as loaded, this device. */
  lists: VaultListsContext;
  hiddenLocked?: boolean;
}

/** What a vault's folder lists show beside its draft. */
export interface VaultListsContext {
  app: Pick<AppSettings, "unlocked_folders" | "backup_folders">;
  /** The vault's lists as loaded, empty for a vault being created: a save sends the change from here. */
  saved: {
    unlocked: DeviceGroups<VaultUnlockedChoice>;
    backups: DeviceGroups<VaultBackupChoice>;
  };
  here: HereDevice | null;
  /** `null` while the vault is being created. */
  vaultId: string | null;
}

export function VaultSettingsForm({
  draft,
  patchDraft,
  displayNameLocked = false,
  displayNameProblem = null,
  otherBackups,
  unlockedLockedHint = null,
  unlockedConfirmLockedHint = null,
  editHold = {},
  lists,
  hiddenLocked = false,
}: VaultSettingsFormProps) {
  const { t } = useTranslation();
  const locks = {
    displayNameLocked,
    displayNameProblem,
    otherBackups,
    unlockedLockedHint,
    unlockedConfirmLockedHint,
    hiddenLocked,
    editHold,
  };

  return (
    <View style={styles.root}>
      {VAULT_SETTINGS_SECTIONS.map((sectionId) => (
        <SettingsAccordionSection
          key={sectionId}
          title={t(`modal.vault_settings.section.${sectionId}` as I18nKey)}
        >
          {renderSection(sectionId, draft, patchDraft, locks, lists)}
        </SettingsAccordionSection>
      ))}
    </View>
  );
}

function renderSection(
  sectionId: VaultSettingsSectionId,
  draft: VaultSettings,
  patchDraft: PatchDraft,
  locks: {
    displayNameLocked: boolean;
    displayNameProblem: ErrorMessage | null;
    otherBackups: OtherBackups;
    unlockedLockedHint: string | null;
    unlockedConfirmLockedHint: string | null;
    hiddenLocked: boolean;
    editHold: VaultEditHold;
  },
  lists: VaultListsContext,
) {
  switch (sectionId) {
    case "vault":
      return (
        <VaultSection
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
        <VaultUnlockedFolderSection
          settings={draft.unlocked_folder}
          saved={lists.saved.unlocked}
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
        <VaultSettingsAutoCloseSection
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
          lists={lists}
          onChange={(patch) => patchDraft("backup", patch)}
        />
      );
    case "privacy":
      return (
        <VaultSettingsPrivacySection
          settings={draft.security}
          plaintext={draft.storage.mode === "plain_text"}
          onChange={(patch) => patchDraft("security", patch)}
        />
      );
  }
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

  return (
    <View style={styles.fields}>
      <FieldLabel>{t("modal.vault_settings.field.vault.order")}</FieldLabel>
      <FieldHint>{t("modal.vault_settings.field.vault.order_help")}</FieldHint>
      <IntegerInput min={0} value={settings.order} onChange={(order) => onChange({ order })} />
      <SwitchRow
        label={t("modal.vault_settings.field.vault.hidden")}
        hint={hiddenLockedHint ?? t("modal.vault_settings.field.vault.hidden_help")}
        value={settings.hidden}
        disabled={hiddenLockedHint !== null}
        onValueChange={(hidden) => onChange({ hidden })}
      />
    </View>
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

  return (
    <View style={styles.fields}>
      <SwitchRow
        label={t("modal.vault_settings.field.file_manager.confirm_delete")}
        hint={t("modal.vault_settings.field.file_manager.confirm_delete_help")}
        value={fileManager.confirm_delete}
        onValueChange={(confirm_delete) => onFileManagerChange({ confirm_delete })}
      />
      <SwitchRow
        label={t("modal.vault_settings.field.file_manager.confirm_suspicious_links")}
        hint={t("modal.vault_settings.field.file_manager.confirm_suspicious_links_help")}
        value={fileManager.confirm_suspicious_links}
        onValueChange={(confirm_suspicious_links) =>
          onFileManagerChange({ confirm_suspicious_links })
        }
      />
    </View>
  );
}

/** What a new name leaves in the folder of the old one, and the choice to take it. */
function OtherBackupsField({ otherBackups }: { otherBackups: OtherBackups }) {
  const { t } = useTranslation();
  if (otherBackups.folders.length === 0) return null;
  return (
    <View style={styles.fieldGroup}>
      {otherBackups.folders.map(({ folder, count }) => (
        <FieldHint key={folder}>
          {count === 1
            ? t("modal.vault_settings.field.vault.others_one", { folder: shownPath(folder) })
            : t("modal.vault_settings.field.vault.others", { folder: shownPath(folder), count })}
        </FieldHint>
      ))}
      <SwitchRow
        label={t("modal.vault_settings.field.vault.take_others")}
        hint={t("modal.vault_settings.field.vault.take_others_help")}
        value={otherBackups.taken}
        onValueChange={otherBackups.setTaken}
      />
    </View>
  );
}

function VaultSection({
  settings,
  onChange,
  hiddenLocked = false,
  displayNameLocked = false,
  displayNameProblem,
  otherBackups,
  editHold,
  fileManager,
  onFileManagerChange,
}: {
  settings: VaultSettings["vault"];
  onChange: (patch: Partial<VaultSettings["vault"]>) => void;
  hiddenLocked?: boolean;
  displayNameLocked?: boolean;
  displayNameProblem: ErrorMessage | null;
  otherBackups: OtherBackups;
  editHold?: VaultEditHold;
  fileManager: VaultSettings["file_manager"];
  onFileManagerChange: (patch: Partial<VaultSettings["file_manager"]>) => void;
}) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  return (
    <View style={styles.fields}>
      <FieldLabel disabled={displayNameLocked}>
        {t("modal.vault_settings.field.vault.display_name")}
      </FieldLabel>
      <FieldHint>
        {displayNameLocked
          ? t(requireVaultEditLockedI18nKey("vault.display_name", editHold))
          : t("modal.vault_settings.field.vault.display_name_help")}
      </FieldHint>
      <ThemedInput
        value={settings.display_name}
        maxLength={VAULT_DISPLAY_NAME_MAX_LENGTH}
        disabled={displayNameLocked}
        autoCorrect={false}
        spellCheck={false}
        onChangeText={(display_name) => onChange({ display_name })}
      />
      {displayNameLocked ? null : <FieldProblem problem={displayNameProblem} />}
      <OtherBackupsField otherBackups={otherBackups} />
      {settings.id ? (
        <View style={styles.fieldGroup}>
          <FieldLabel>{t("modal.vault_settings.field.vault.id")}</FieldLabel>
          <FieldHint>{t("modal.vault_settings.field.vault.id_help")}</FieldHint>
          <View
            style={[
              styles.readOnlyBox,
              {
                backgroundColor: colors.surfaceContainer,
                borderColor: colors.outlineVariant,
              },
            ]}
          >
            <Text selectable style={[typography.mono, { color: colors.onSurfaceVariant }]}>
              {settings.id}
            </Text>
          </View>
        </View>
      ) : null}
      <VaultListFields
        settings={{ order: settings.order, hidden: settings.hidden || hiddenLocked }}
        onChange={onChange}
        hiddenLockedHint={
          hiddenLocked ? t("modal.vault_settings.field.vault.hidden_locked_by_group") : null
        }
      />
      <VaultFileManagerFields fileManager={fileManager} onFileManagerChange={onFileManagerChange} />
    </View>
  );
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
}: {
  settings: VaultSettings["storage"];
  onChange: (patch: Partial<VaultSettings["storage"]>) => void;
  /** The choice takes no input: a copied store's value, or a change that runs. */
  disabled?: boolean;
  /** Why the choice cannot change, above the options. */
  disabledLine?: string | null;
  /** Under the plain-text option: where its files would be written on this device. */
  plainNote?: ReactNode;
  /** Between the intro and the options: the Storage screen's password. */
  aboveChoice?: ReactNode;
}) {
  const { t } = useTranslation();
  const warning = STORAGE_WARNING[settings.mode];
  return (
    <View style={styles.fields}>
      <FieldHint>{t("modal.storage.intro")}</FieldHint>
      {aboveChoice}
      <FieldLabel disabled={disabled}>{t("modal.storage.field.mode")}</FieldLabel>
      <FieldHint>{t("modal.storage.field.mode_help")}</FieldHint>
      {disabledLine ? <FieldHint>{disabledLine}</FieldHint> : null}
      <RadioGroup>
        {STORAGE_RADIOS.map(({ mode, badge, tone }) => (
          <PolicyRadioOption
            key={mode}
            value={mode}
            checked={settings.mode === mode}
            disabled={disabled}
            title={t(`modal.storage.option.${mode}` as I18nKey)}
            description={t(`modal.storage.option.${mode}_desc` as I18nKey)}
            badge={badge}
            tone={tone}
            footer={
              mode === "plain_text" ? (
                <View style={styles.fields}>
                  <SwitchRow
                    label={t("modal.storage.field.plain_files")}
                    hint={t("modal.storage.field.plain_files_help")}
                    value={settings.plain_files === "chosen"}
                    disabled={disabled}
                    onValueChange={(chosen) =>
                      onChange({ plain_files: chosen ? "chosen" : "whole" })
                    }
                  />
                  {plainNote}
                </View>
              ) : undefined
            }
            onSelect={() => onChange({ mode })}
          />
        ))}
      </RadioGroup>
      {warning ? <FieldHint>{t(warning)}</FieldHint> : null}
    </View>
  );
}

export function VaultSettingsAutoCloseSection({
  autoClose,
  onAutoCloseChange,
}: {
  autoClose: VaultSettings["auto_close"];
  onAutoCloseChange: (patch: Partial<VaultSettings["auto_close"]>) => void;
}) {
  const { t } = useTranslation();

  return (
    <View style={styles.fields}>
      <SwitchRow
        label={t("modal.vault_settings.field.auto_close.enabled")}
        value={autoClose.enabled}
        onValueChange={(enabled) => onAutoCloseChange({ enabled })}
      />
      <FieldLabel disabled={!autoClose.enabled}>
        {t("modal.vault_settings.field.auto_close.when_busy")}
      </FieldLabel>
      <FieldHint disabled={!autoClose.enabled}>
        {t("modal.vault_settings.field.auto_close.when_busy_help")}
      </FieldHint>
      <RadioGroup>
        {AUTO_CLOSE_WHEN_BUSY.map((value) => (
          <PolicyRadioOption
            key={value}
            value={value}
            checked={autoClose.when_busy === value}
            disabled={!autoClose.enabled}
            title={t(`modal.vault_settings.field.auto_close.when_busy.${value}`)}
            description={t(`modal.vault_settings.field.auto_close.when_busy.${value}_desc`)}
            onSelect={() => onAutoCloseChange({ when_busy: value })}
          />
        ))}
      </RadioGroup>
      <FieldLabel disabled={!autoClose.enabled}>
        {t("modal.vault_settings.field.auto_close.idle_minutes")}
      </FieldLabel>
      <FieldHint disabled={!autoClose.enabled}>
        {t("modal.vault_settings.field.auto_close.idle_minutes_help")}
      </FieldHint>
      <IntegerInput
        min={IDLE_AUTO_CLOSE_MINUTES_MIN}
        max={IDLE_AUTO_CLOSE_MINUTES_MAX}
        disabled={!autoClose.enabled}
        value={autoClose.idle_minutes}
        onChange={(idle_minutes) => onAutoCloseChange({ idle_minutes })}
      />
    </View>
  );
}

export function VaultSettingsClipboardSection({
  clipboard,
  onClipboardChange,
}: {
  clipboard: VaultSettings["clipboard"];
  onClipboardChange: (patch: Partial<VaultSettings["clipboard"]>) => void;
}) {
  const { t } = useTranslation();
  const passwordSettings = useOptionalPasswordSettings();

  return (
    <View style={styles.fields}>
      <SwitchRow
        label={t("modal.vault_settings.field.clipboard.enabled")}
        hint={t("modal.vault_settings.field.clipboard.enabled_help", {
          seconds: String(passwordSettings.clipboard_clear_seconds),
        })}
        value={clipboard.enabled}
        onValueChange={(enabled) => onClipboardChange({ enabled })}
      />
      <FieldLabel disabled={!clipboard.enabled}>
        {t("modal.vault_settings.field.clipboard.clear_minutes")}
      </FieldLabel>
      <FieldHint disabled={!clipboard.enabled}>
        {t("modal.vault_settings.field.clipboard.clear_minutes_help")}
      </FieldHint>
      <IntegerInput
        min={CLIPBOARD_CLEAR_MINUTES_MIN}
        max={CLIPBOARD_CLEAR_MINUTES_MAX}
        disabled={!clipboard.enabled}
        value={clipboard.clear_minutes}
        onChange={(clear_minutes) => onClipboardChange({ clear_minutes })}
      />
      <FieldHint>{t("modal.vault_settings.field.clipboard.limitations")}</FieldHint>
    </View>
  );
}

export function VaultSettingsBackupSection({
  settings,
  lists,
  onChange,
}: {
  settings: VaultSettings["backup"];
  lists: VaultListsContext;
  onChange: (patch: Partial<VaultSettings["backup"]>) => void;
}) {
  const { t } = useTranslation();
  const keepLastRef = useRef<TextInput>(null);
  return (
    <View style={styles.fields}>
      <SwitchRow
        label={t("modal.vault_settings.field.backup.enabled")}
        value={settings.enabled}
        onValueChange={(enabled) => onChange({ enabled })}
      />
      <FieldLabel disabled={!settings.enabled}>
        {t("modal.vault_settings.field.backup.when")}
      </FieldLabel>
      <RadioGroup>
        <PolicyRadioOption
          value="changed"
          checked={settings.skip_unchanged}
          disabled={!settings.enabled}
          title={t("modal.vault_settings.option.backup.changed")}
          description={t("modal.vault_settings.option.backup.changed_desc")}
          onSelect={() => onChange({ skip_unchanged: true })}
          footer={
            <SwitchRow
              label={t("modal.vault_settings.field.backup.keep_current")}
              hint={t("modal.vault_settings.field.backup.keep_current_help")}
              value={settings.keep_current}
              disabled={!settings.enabled}
              onValueChange={(keep_current) => onChange({ keep_current })}
            />
          }
        />
        <PolicyRadioOption
          value="every_close"
          checked={!settings.skip_unchanged}
          disabled={!settings.enabled}
          title={t("modal.vault_settings.option.backup.every_lock")}
          description={t("modal.vault_settings.option.backup.every_lock_desc")}
          onSelect={() => onChange({ skip_unchanged: false })}
        />
      </RadioGroup>
      <FieldLabel disabled={!settings.enabled}>
        {t("modal.vault_settings.field.backup.retention")}
      </FieldLabel>
      <RadioGroup>
        <PolicyRadioOption
          value="keep_last"
          checked={settings.retention === "keep_last"}
          disabled={!settings.enabled}
          title={t("modal.vault_settings.option.backup.keep_last")}
          description={t("modal.vault_settings.option.backup.keep_last_desc")}
          onSelect={() => onChange({ retention: "keep_last" })}
          primaryInputRef={keepLastRef}
          footer={
            <View style={styles.fieldGroup}>
              <FieldLabel>{t("modal.vault_settings.field.backup.keep_last")}</FieldLabel>
              <IntegerInput
                ref={keepLastRef}
                min={1}
                max={99}
                disabled={!settings.enabled}
                value={settings.keep_last}
                onChange={(keep_last) => onChange({ keep_last })}
              />
            </View>
          }
        />
        <PolicyRadioOption
          value="keep_all"
          checked={settings.retention === "keep_all"}
          disabled={!settings.enabled}
          title={t("modal.vault_settings.option.backup.keep_all")}
          description={t("modal.vault_settings.option.backup.keep_all_desc")}
          onSelect={() => onChange({ retention: "keep_all" })}
        />
      </RadioGroup>
      <VaultBackupFolderField
        devices={settings.devices}
        saved={lists.saved.backups}
        here={lists.here}
        vaultId={lists.vaultId}
        appBackups={lists.app.backup_folders}
        onChange={(devices) => onChange({ devices })}
      />
    </View>
  );
}

/** The create wizard's Unlock effort section. */
export function KdfSection({
  value,
  onChange,
  choosesEffort = true,
  archiveKdf = null,
}: {
  /** The effort the new store is sealed with: `vault.header`, not `vault_settings.toml`. */
  value: KdfChoice;
  onChange: (next: KdfChoice) => void;
  /** False for a store `.zip` or a backup, whose header already holds the effort. */
  choosesEffort?: boolean;
  /** The effort that header holds, shown locked; `null` checks no option. */
  archiveKdf?: KdfCost | null;
}) {
  const { t } = useTranslation();
  const shown = choosesEffort ? value : archiveKdf ? kdfChoiceFromCost(archiveKdf) : null;

  return (
    <View style={styles.fields}>
      <FieldHint disabled={!choosesEffort}>{t("modal.vault_settings.section.kdf_intro")}</FieldHint>
      <KdfCostFields value={shown} disabled={!choosesEffort} onChange={onChange} />
      {!choosesEffort ? (
        <FieldHint>{t("modal.vault_settings.field.kdf.import_package")}</FieldHint>
      ) : null}
    </View>
  );
}

export function VaultSettingsGroupSection({
  groups,
  selectedGroupId,
  newGroupName,
  includeHidden = false,
  onSelectedGroupIdChange,
  onNewGroupNameChange,
}: {
  groups: readonly VaultGroup[];
  selectedGroupId: string;
  newGroupName: string;
  includeHidden?: boolean;
  onSelectedGroupIdChange: (groupId: string) => void;
  onNewGroupNameChange: (name: string) => void;
}) {
  const { t } = useTranslation();
  const creating = Boolean(newGroupName.trim());
  const pickerGroups = groupsForAssignmentPicker(groups, { includeHidden, selectedGroupId });
  const groupOptions = [
    groupAssignmentClearOption(creating ? "" : selectedGroupId, t),
    ...pickerGroups.map((group) => ({ value: group.id, label: group.displayName })),
  ];
  return (
    <View style={styles.fields}>
      <Select
        label={t("vault.group.assignment.section")}
        value={creating ? "" : selectedGroupId}
        options={groupOptions}
        disabled={creating}
        onChange={onSelectedGroupIdChange}
      />
      <FieldLabel>{t("modal.vault_settings.field.group.new_name")}</FieldLabel>
      <ThemedInput
        value={newGroupName}
        maxLength={VAULT_DISPLAY_NAME_MAX_LENGTH}
        autoCorrect={false}
        spellCheck={false}
        onChangeText={onNewGroupNameChange}
        placeholder={t("vault.group.create.name_label")}
      />
      <DisplayNameFieldError name={newGroupName} allowEmpty />
      <FieldHint>{t("modal.vault_settings.field.group.new_name_help")}</FieldHint>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { gap: spacing.sm },
  fields: { gap: spacing.md },
  fieldGroup: { gap: spacing.xs },
  readOnlyBox: {
    borderRadius: radii.md,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
});
