import { useRef, type ReactNode } from "react";
import { StyleSheet, Text, type TextInput, View } from "react-native";
import {
  AUTO_CLOSE_WHEN_BUSY,
  CLIPBOARD_CLEAR_MINUTES_MAX,
  CLIPBOARD_CLEAR_MINUTES_MIN,
  IDLE_AUTO_CLOSE_MINUTES_MAX,
  IDLE_AUTO_CLOSE_MINUTES_MIN,
  VAULT_DISPLAY_NAME_MAX_LENGTH,
  VAULT_SETTINGS_SECTIONS,
  type AppSettingsConfig,
  type DeviceGroups,
  type HereDevice,
  type VaultBackupChoice,
  type VaultUnlockedChoice,
  type KdfChoice,
  type KdfCost,
  type PolicyRadioBadge,
  type StorageMode,
  type VaultConfigEditHold,
  type VaultGroup,
  type VaultSettingsConfig,
  type VaultSettingsSectionId,
  groupsForAssignmentPicker,
  groupAssignmentClearOption,
  kdfChoiceFromCost,
  requireVaultConfigEditLockedI18nKey,
} from "@upriv/shared";
import { useOptionalPasswordSettings } from "@/features/system/settings";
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
  VaultSettingsOverwritingSection,
  VaultUnlockedFolderSection,
} from "@/components/settings";
import {
  FieldHint,
  FieldLabel,
  RadioGroup,
  SwitchRow,
  ThemedInput,
  DisplayNameFieldError,
} from "@/components/settings/settingsFields";

type PatchDraft = <S extends keyof VaultSettingsConfig>(
  section: S,
  patch: Partial<VaultSettingsConfig[S]>,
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
  draft: VaultSettingsConfig;
  patchDraft: PatchDraft;
  displayNameLocked?: boolean;
  /** The typed name slugs to another vault. */
  displayNameTaken?: boolean;
  /** Why this device's unlocked folder group cannot change now; `null` when it can. */
  unlockedLockedHint?: string | null;
  /** Why `confirm` cannot change now (only editable while the vault is open); `null` when it can. */
  unlockedConfirmLockedHint?: string | null;
  /** Work beside the vault's status that locks fields (`vaultConfigEditHold`). */
  editHold?: VaultConfigEditHold;
  /** What the folder lists need: the app's lists, the vault's as loaded, this device. */
  lists: VaultListsContext;
  hiddenLocked?: boolean;
}

/** What a vault's folder lists show beside its draft. */
export interface VaultListsContext {
  app: Pick<AppSettingsConfig, "unlocked_folders" | "backups">;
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
  displayNameTaken = false,
  unlockedLockedHint = null,
  unlockedConfirmLockedHint = null,
  editHold = {},
  lists,
  hiddenLocked = false,
}: VaultSettingsFormProps) {
  const { t } = useTranslation();
  const locks = {
    displayNameLocked,
    displayNameTaken,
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
          title={t(`modal.settings.section.${sectionId}` as I18nKey)}
        >
          {renderSection(sectionId, draft, patchDraft, locks, lists)}
        </SettingsAccordionSection>
      ))}
    </View>
  );
}

function renderSection(
  sectionId: VaultSettingsSectionId,
  draft: VaultSettingsConfig,
  patchDraft: PatchDraft,
  locks: {
    displayNameLocked: boolean;
    displayNameTaken: boolean;
    unlockedLockedHint: string | null;
    unlockedConfirmLockedHint: string | null;
    hiddenLocked: boolean;
    editHold: VaultConfigEditHold;
  },
  lists: VaultListsContext,
) {
  switch (sectionId) {
    case "vault":
      return (
        <VaultSection
          config={draft.vault}
          hiddenLocked={locks.hiddenLocked}
          displayNameLocked={locks.displayNameLocked}
          displayNameTaken={locks.displayNameTaken}
          editHold={locks.editHold}
          onChange={(patch) => patchDraft("vault", patch)}
          fileManager={draft.file_manager}
          onFileManagerChange={(patch) => patchDraft("file_manager", patch)}
        />
      );
    case "unlocked_folder":
      return (
        <VaultUnlockedFolderSection
          config={draft.unlocked_folder}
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
          config={draft.backup}
          lists={lists}
          onChange={(patch) => patchDraft("backup", patch)}
        />
      );
    case "overwriting":
      return (
        <VaultSettingsOverwritingSection
          config={draft.security}
          plaintext={draft.storage.mode === "plain_text"}
          onChange={(patch) => patchDraft("security", patch)}
        />
      );
  }
}

type VaultListConfig = Pick<VaultSettingsConfig["vault"], "order" | "hidden">;

/** The vault's place in the list: vault settings and the create wizard. */
export function VaultListFields({
  config,
  onChange,
  hiddenLockedHint = null,
}: {
  config: VaultListConfig;
  onChange: (patch: Partial<VaultListConfig>) => void;
  /** Why Hide this vault cannot change now; `null` when it can. */
  hiddenLockedHint?: string | null;
}) {
  const { t } = useTranslation();

  return (
    <View style={styles.fields}>
      <FieldLabel>{t("modal.settings.field.vault.order")}</FieldLabel>
      <FieldHint>{t("modal.settings.field.vault.order_help")}</FieldHint>
      <IntegerInput min={0} value={config.order} onChange={(order) => onChange({ order })} />
      <SwitchRow
        label={t("modal.settings.field.vault.hidden")}
        hint={hiddenLockedHint ?? t("modal.settings.field.vault.hidden_help")}
        value={config.hidden}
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
  fileManager: VaultSettingsConfig["file_manager"];
  onFileManagerChange: (patch: Partial<VaultSettingsConfig["file_manager"]>) => void;
}) {
  const { t } = useTranslation();

  return (
    <View style={styles.fields}>
      <SwitchRow
        label={t("modal.settings.field.file_manager.confirm_delete")}
        hint={t("modal.settings.field.file_manager.confirm_delete_help")}
        value={fileManager.confirm_delete}
        onValueChange={(confirm_delete) => onFileManagerChange({ confirm_delete })}
      />
      <SwitchRow
        label={t("modal.settings.field.file_manager.confirm_suspicious_links")}
        hint={t("modal.settings.field.file_manager.confirm_suspicious_links_help")}
        value={fileManager.confirm_suspicious_links}
        onValueChange={(confirm_suspicious_links) =>
          onFileManagerChange({ confirm_suspicious_links })
        }
      />
    </View>
  );
}

function VaultSection({
  config,
  onChange,
  hiddenLocked = false,
  displayNameLocked = false,
  displayNameTaken = false,
  editHold,
  fileManager,
  onFileManagerChange,
}: {
  config: VaultSettingsConfig["vault"];
  onChange: (patch: Partial<VaultSettingsConfig["vault"]>) => void;
  hiddenLocked?: boolean;
  displayNameLocked?: boolean;
  displayNameTaken?: boolean;
  editHold?: VaultConfigEditHold;
  fileManager: VaultSettingsConfig["file_manager"];
  onFileManagerChange: (patch: Partial<VaultSettingsConfig["file_manager"]>) => void;
}) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  return (
    <View style={styles.fields}>
      <FieldLabel disabled={displayNameLocked}>
        {t("modal.settings.field.vault.display_name")}
      </FieldLabel>
      <FieldHint>
        {displayNameLocked
          ? t(requireVaultConfigEditLockedI18nKey("vault.display_name", editHold))
          : t("modal.settings.field.vault.display_name_help")}
      </FieldHint>
      <ThemedInput
        value={config.display_name}
        maxLength={VAULT_DISPLAY_NAME_MAX_LENGTH}
        disabled={displayNameLocked}
        autoCorrect={false}
        spellCheck={false}
        onChangeText={(display_name) => onChange({ display_name })}
      />
      {displayNameLocked ? null : <DisplayNameFieldError name={config.display_name} />}
      {displayNameLocked || !displayNameTaken ? null : (
        <Text
          style={[typography.body, { color: colors.onErrorContainer }]}
          accessibilityRole="alert"
        >
          {t("vault.create.error.duplicate")}
        </Text>
      )}
      {config.id ? (
        <View style={styles.fieldGroup}>
          <FieldLabel>{t("modal.settings.field.vault.id")}</FieldLabel>
          <FieldHint>{t("modal.settings.field.vault.id_help")}</FieldHint>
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
              {config.id}
            </Text>
          </View>
        </View>
      ) : null}
      <VaultListFields
        config={{ order: config.order, hidden: config.hidden || hiddenLocked }}
        onChange={onChange}
        hiddenLockedHint={
          hiddenLocked ? t("modal.settings.field.vault.hidden_locked_by_group") : null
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
  config,
  onChange,
  disabled = false,
  disabledLine = null,
  plainNote,
  aboveChoice,
}: {
  config: VaultSettingsConfig["storage"];
  onChange: (patch: Partial<VaultSettingsConfig["storage"]>) => void;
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
  const warning = STORAGE_WARNING[config.mode];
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
            checked={config.mode === mode}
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
                    value={config.plain_files === "chosen"}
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
  autoClose: VaultSettingsConfig["auto_close"];
  onAutoCloseChange: (patch: Partial<VaultSettingsConfig["auto_close"]>) => void;
}) {
  const { t } = useTranslation();

  return (
    <View style={styles.fields}>
      <SwitchRow
        label={t("modal.settings.field.auto_close.enabled")}
        value={autoClose.enabled}
        onValueChange={(enabled) => onAutoCloseChange({ enabled })}
      />
      <FieldLabel disabled={!autoClose.enabled}>
        {t("modal.settings.field.auto_close.when_busy")}
      </FieldLabel>
      <FieldHint disabled={!autoClose.enabled}>
        {t("modal.settings.field.auto_close.when_busy_help")}
      </FieldHint>
      <RadioGroup>
        {AUTO_CLOSE_WHEN_BUSY.map((value) => (
          <PolicyRadioOption
            key={value}
            value={value}
            checked={autoClose.when_busy === value}
            disabled={!autoClose.enabled}
            title={t(`modal.settings.field.auto_close.when_busy.${value}`)}
            description={t(`modal.settings.field.auto_close.when_busy.${value}_desc`)}
            onSelect={() => onAutoCloseChange({ when_busy: value })}
          />
        ))}
      </RadioGroup>
      <FieldLabel disabled={!autoClose.enabled}>
        {t("modal.settings.field.auto_close.idle_minutes")}
      </FieldLabel>
      <FieldHint disabled={!autoClose.enabled}>
        {t("modal.settings.field.auto_close.idle_minutes_help")}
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
  clipboard: VaultSettingsConfig["clipboard"];
  onClipboardChange: (patch: Partial<VaultSettingsConfig["clipboard"]>) => void;
}) {
  const { t } = useTranslation();
  const passwordSettings = useOptionalPasswordSettings();

  return (
    <View style={styles.fields}>
      <SwitchRow
        label={t("modal.settings.field.clipboard.enabled")}
        hint={t("modal.settings.field.clipboard.enabled_help", {
          seconds: String(passwordSettings.clipboard_clear_seconds),
        })}
        value={clipboard.enabled}
        onValueChange={(enabled) => onClipboardChange({ enabled })}
      />
      <FieldLabel disabled={!clipboard.enabled}>
        {t("modal.settings.field.clipboard.clear_minutes")}
      </FieldLabel>
      <FieldHint disabled={!clipboard.enabled}>
        {t("modal.settings.field.clipboard.clear_minutes_help")}
      </FieldHint>
      <IntegerInput
        min={CLIPBOARD_CLEAR_MINUTES_MIN}
        max={CLIPBOARD_CLEAR_MINUTES_MAX}
        disabled={!clipboard.enabled}
        value={clipboard.clear_minutes}
        onChange={(clear_minutes) => onClipboardChange({ clear_minutes })}
      />
      <FieldHint>{t("modal.settings.field.clipboard.limitations")}</FieldHint>
    </View>
  );
}

export function VaultSettingsBackupSection({
  config,
  lists,
  onChange,
}: {
  config: VaultSettingsConfig["backup"];
  lists: VaultListsContext;
  onChange: (patch: Partial<VaultSettingsConfig["backup"]>) => void;
}) {
  const { t } = useTranslation();
  const keepLastRef = useRef<TextInput>(null);
  return (
    <View style={styles.fields}>
      <SwitchRow
        label={t("modal.settings.field.backup.enabled")}
        value={config.enabled}
        onValueChange={(enabled) => onChange({ enabled })}
      />
      <FieldLabel disabled={!config.enabled}>{t("modal.settings.field.backup.when")}</FieldLabel>
      <RadioGroup>
        <PolicyRadioOption
          value="changed"
          checked={config.skip_unchanged}
          disabled={!config.enabled}
          title={t("modal.settings.option.backup.changed")}
          description={t("modal.settings.option.backup.changed_desc")}
          onSelect={() => onChange({ skip_unchanged: true })}
          footer={
            <SwitchRow
              label={t("modal.settings.field.backup.keep_current")}
              hint={t("modal.settings.field.backup.keep_current_help")}
              value={config.keep_current}
              disabled={!config.enabled}
              onValueChange={(keep_current) => onChange({ keep_current })}
            />
          }
        />
        <PolicyRadioOption
          value="every_close"
          checked={!config.skip_unchanged}
          disabled={!config.enabled}
          title={t("modal.settings.option.backup.every_lock")}
          description={t("modal.settings.option.backup.every_lock_desc")}
          onSelect={() => onChange({ skip_unchanged: false })}
        />
      </RadioGroup>
      <FieldLabel disabled={!config.enabled}>
        {t("modal.settings.field.backup.retention")}
      </FieldLabel>
      <RadioGroup>
        <PolicyRadioOption
          value="keep_last"
          checked={config.retention === "keep_last"}
          disabled={!config.enabled}
          title={t("modal.settings.option.backup.keep_last")}
          description={t("modal.settings.option.backup.keep_last_desc")}
          onSelect={() => onChange({ retention: "keep_last" })}
          primaryInputRef={keepLastRef}
          footer={
            <View style={styles.fieldGroup}>
              <FieldLabel>{t("modal.settings.field.backup.keep_last")}</FieldLabel>
              <IntegerInput
                ref={keepLastRef}
                min={1}
                max={99}
                disabled={!config.enabled}
                value={config.keep_last}
                onChange={(keep_last) => onChange({ keep_last })}
              />
            </View>
          }
        />
        <PolicyRadioOption
          value="keep_all"
          checked={config.retention === "keep_all"}
          disabled={!config.enabled}
          title={t("modal.settings.option.backup.keep_all")}
          description={t("modal.settings.option.backup.keep_all_desc")}
          onSelect={() => onChange({ retention: "keep_all" })}
        />
      </RadioGroup>
      <VaultBackupFolderField
        devices={config.devices}
        saved={lists.saved.backups}
        here={lists.here}
        vaultId={lists.vaultId}
        appBackups={lists.app.backups}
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
  /** The effort the new store is sealed with: `vault.header`, not `config.toml`. */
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
      <FieldHint disabled={!choosesEffort}>{t("modal.settings.section.kdf_intro")}</FieldHint>
      <KdfCostFields value={shown} disabled={!choosesEffort} onChange={onChange} />
      {!choosesEffort ? (
        <FieldHint>{t("modal.settings.field.kdf.import_package")}</FieldHint>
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
      <FieldLabel>{t("modal.settings.field.group.new_name")}</FieldLabel>
      <ThemedInput
        value={newGroupName}
        maxLength={VAULT_DISPLAY_NAME_MAX_LENGTH}
        autoCorrect={false}
        spellCheck={false}
        onChangeText={onNewGroupNameChange}
        placeholder={t("vault.group.create.name_label")}
      />
      <DisplayNameFieldError name={newGroupName} allowEmpty />
      <FieldHint>{t("modal.settings.field.group.new_name_help")}</FieldHint>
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
