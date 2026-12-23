import { useMemo, useRef, useState, type ReactNode } from "react";
import { Platform, StyleSheet, Text, View, type TextInput } from "react-native";
import {
  CREATE_VAULT_ARCHIVE_PASSWORD_CLEARED,
  createVaultErrorMessage,
  createVaultErrorsForField,
  createVaultImportNeedsArchivePassword,
  createVaultImportSelectionPatch,
  createVaultMakesNewStore,
  createVaultPasswordIntro,
  createVaultSetsPassword,
  createVaultSettingsLocked,
  createVaultSourcePatch,
  importCopiesFolder,
  importExtractApplies,
  importKeepBackupsApplies,
  importKeepSettingsApplies,
  importKeepWorkspaceApplies,
  importNoteLine,
  importPending,
  importSourceLines,
  importsVaultCopy,
  importVaultOnlyApplies,
  isSafContentUri,
  validateCreateVaultStep,
  isHiddenGroup,
  groupsForAssignmentPicker,
  groupAssignmentClearOption,
  NO_VAULT_GROUPS,
  VAULT_DISPLAY_NAME_MAX_LENGTH,
  vaultPublicText,
  type CreateVaultDraft,
  type CreateVaultImportShape,
  type CreateVaultSource,
  type CreateVaultStepId,
  type CreateVaultValidationCode,
  type ErrorMessage,
  type I18nKey,
  type ImportLine,
  type PasswordWeakness,
  type VaultGroup,
} from "@upriv/shared";
import { releasePendingImport } from "@/platform/native/contentTreeImport";
import { useCreateVaultService } from "@/platform/services";
import { useOptionalPasswordSettings } from "@/features/system/settings";
import { useGeneratePassword } from "@/hooks/useGeneratePassword";
import { useTranslation } from "@/i18n";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";
import { PathField } from "@/components/PathField";
import {
  Button,
  ElapsedTime,
  JobStopButton,
  PasswordWeaknessNotice,
  Select,
} from "@/components/ui";
import {
  IntegerInput,
  PolicyRadioOption,
  SettingsAccordionSection,
  VaultSettingsOverwritingSection,
} from "@/components/settings";
import {
  FieldHint,
  FieldLabel,
  FieldLabelRow,
  GeneratePasswordButton,
  PasswordInput,
  RadioGroup,
  SwitchRow,
  ThemedInput,
  Warning,
  DisplayNameFieldError,
} from "@/components/settings/settingsFields";
import {
  KdfSection,
  VaultSettingsAutoCloseSection,
  VaultSettingsBackupSection,
  VaultSettingsClipboardSection,
  VaultSettingsStorageSection,
  type VaultListsContext,
} from "@/features/vaults/settings/vaultSettingsForm";
import { VaultUnlockedFolderSection } from "@/components/settings";
import { useOperationLimit, type CreateVaultStepFocusProps } from "@upriv/shared/react";

let importPickGeneration = 0;

/** Drop a folder or file pick that finishes after the wizard moved on. */
export function invalidateImportPicks(): void {
  importPickGeneration += 1;
}

interface StepProps extends Partial<CreateVaultStepFocusProps> {
  draft: CreateVaultDraft;
  errors: readonly CreateVaultValidationCode[];
  onChange: (patch: Partial<CreateVaultDraft>) => void;
  groups?: readonly VaultGroup[];
  /** The groups did not load: the group fields stay off. */
  groupsUnavailable?: boolean;
  includeHidden?: boolean;
  /** The folder lists of a new vault: the app's lists and this device; nothing saved yet. */
  lists?: VaultListsContext;
  /** The chosen folder's files go in, and it could not be listed. */
  folderListingFailed?: boolean;
}

/** Says why fields are locked and where to go. Shows only while they are. */
function SettingsLockedNotice({ draft }: { draft: CreateVaultDraft }) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  if (!createVaultSettingsLocked(draft)) return null;
  return (
    <View
      accessibilityRole="alert"
      style={[styles.lockedNotice, { borderColor: colors.vaultStatusRecovery }]}
    >
      <Text style={typography.body}>{t("vault.create.settings_locked")}</Text>
    </View>
  );
}

/**
 * Inputs a `.7z` may fill. They lock until its password test passes; the step
 * and the section around them stay open.
 */
function SettingsLockedFields({
  draft,
  children,
}: {
  draft: CreateVaultDraft;
  children: ReactNode;
}) {
  const locked = createVaultSettingsLocked(draft);
  return (
    <View
      pointerEvents={locked ? "none" : "auto"}
      accessibilityElementsHidden={locked}
      importantForAccessibility={locked ? "no-hide-descendants" : "auto"}
      style={locked ? styles.locked : undefined}
    >
      {children}
    </View>
  );
}

export function renderCreateVaultStep(
  stepId: CreateVaultStepId,
  props: StepProps & PasswordTestProps,
) {
  switch (stepId) {
    case "source":
      return <CreateVaultSourceStep {...props} />;
    case "identity":
      return <CreateVaultIdentityStep {...props} />;
    case "password":
      return <CreateVaultPasswordStep {...props} />;
    case "general":
      return <CreateVaultGeneralStep {...props} />;
    case "advanced":
      return <CreateVaultAdvancedStep {...props} />;
    default:
      return null;
  }
}

function FieldErrors({
  errors,
  testError = null,
}: {
  errors: readonly CreateVaultValidationCode[];
  /** Why the `.7z` password test could not tell. */
  testError?: ErrorMessage | null;
}) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  if (errors.length === 0) return null;
  return (
    <View accessibilityRole="alert" style={styles.fieldErrors}>
      {errors.map((code) => {
        const message = createVaultErrorMessage(code, testError);
        return (
          <Text key={code} style={[typography.caption, { color: colors.onErrorContainer }]}>
            {t(message.key, message.params)}
          </Text>
        );
      })}
    </View>
  );
}

/** A line about the chosen file or folder. */
function ImportLineText({ line }: { line: ImportLine }) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  return (
    <Text
      accessibilityRole={line.warning ? "alert" : undefined}
      style={[
        typography.caption,
        { color: line.warning ? colors.onErrorContainer : colors.onSurfaceVariant },
      ]}
    >
      {t(line.key, line.params)}
    </Text>
  );
}

function CreateVaultSourceStep({
  draft,
  errors,
  onChange,
  folderListingFailed = false,
}: StepProps) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  const createVaultService = useCreateVaultService();
  /** Why the last pick failed; `null` once a pick answers. */
  const [pickError, setPickError] = useState<I18nKey | null>(null);
  const { visible: checkingShows } = useOperationLimit(importPending(draft));

  const chooseSource = (source: CreateVaultSource) => {
    if (draft.source === source) return;
    invalidateImportPicks();
    setPickError(null);
    releasePendingImport(draft.importFilePath);
    onChange(createVaultSourcePatch(source));
  };

  const acceptPicked = (
    generation: number,
    picked: { path: string; fileName: string } | null,
    shape: CreateVaultImportShape,
  ) => {
    if (!picked) return;
    if (generation !== importPickGeneration) {
      releasePendingImport(picked.path);
      return;
    }
    // Also when it is the same folder again: every pick is let go on its own.
    releasePendingImport(draft.importFilePath);
    onChange(createVaultImportSelectionPatch({ ...picked, shape }));
  };

  const chooseImportFile = () => {
    const generation = importPickGeneration;
    setPickError(null);
    void createVaultService.selectImportPackageForProbe().then(
      (picked) => acceptPicked(generation, picked, "file"),
      () => {
        if (generation === importPickGeneration) setPickError("error.import_source_unreadable");
      },
    );
  };

  const chooseImportFolder = () => {
    const generation = importPickGeneration;
    setPickError(null);
    void createVaultService.selectImportFolder?.().then(
      (picked) => acceptPicked(generation, picked, "directory"),
      () => {
        if (generation === importPickGeneration) {
          setPickError("vault.create.import_folder_unreadable");
        }
      },
    );
  };

  const showFolder = Platform.OS === "android" && Boolean(createVaultService.selectImportFolder);
  const problem =
    pickError ?? (folderListingFailed ? "vault.create.import_folder_unreadable" : null);
  // Import chosen and still missing a usable file or folder (not while core looks into it).
  const importNeedsStep =
    draft.source === "import" &&
    (folderListingFailed ||
      validateCreateVaultStep("source", draft, []).some((code) => code !== "import_pending"));

  const importFilePicker = (
    <View style={styles.fields}>
      <PathField
        value={draft.source === "import" ? draft.importFileName : ""}
        openPath={draft.source === "import" ? draft.importFilePath : ""}
        editable={false}
        placeholder={t("vault.create.import_file_placeholder")}
      />
      <Button
        label={t("vault.create.action.choose_file")}
        variant="ghost"
        onPress={chooseImportFile}
      />
      {showFolder ? (
        <Button
          label={t("vault.create.action.choose_folder")}
          variant="ghost"
          onPress={chooseImportFolder}
        />
      ) : null}
      {problem ? (
        <Text
          accessibilityRole="alert"
          style={[typography.caption, { color: colors.onErrorContainer }]}
        >
          {t(problem)}
        </Text>
      ) : null}
      {checkingShows ? (
        <Text
          accessibilityLiveRegion="polite"
          style={[typography.caption, { color: colors.onSurfaceVariant }]}
        >
          {t("vault.create.error.import_pending")}
        </Text>
      ) : null}
      {importVaultOnlyApplies(draft) ? (
        <SwitchRow
          label={t("vault.create.vault_only")}
          hint={t(
            draft.importOtherItems === 1
              ? "vault.create.vault_only_hint_one"
              : "vault.create.vault_only_hint",
            { count: draft.importOtherItems },
          )}
          value={draft.importVaultOnly}
          onValueChange={(importVaultOnly) =>
            onChange({ importVaultOnly, password: "", passwordConfirm: "" })
          }
        />
      ) : null}
      {importExtractApplies(draft) ? (
        <SwitchRow
          label={t("vault.create.extract")}
          hint={t("vault.create.extract_hint")}
          value={draft.importExtract}
          onValueChange={(importExtract) =>
            onChange({
              importExtract,
              password: "",
              passwordConfirm: "",
              ...CREATE_VAULT_ARCHIVE_PASSWORD_CLEARED,
            })
          }
        />
      ) : null}
      {importKeepWorkspaceApplies(draft) ? (
        <SwitchRow
          label={t("vault.create.keep_workspace")}
          hint={t("vault.create.keep_workspace_hint")}
          value={draft.importKeepWorkspace}
          onValueChange={(importKeepWorkspace) => onChange({ importKeepWorkspace })}
        />
      ) : null}
      {importKeepSettingsApplies(draft) ? (
        <SwitchRow
          label={t("vault.create.keep_settings")}
          hint={t(
            draft.importSettingsTooNew
              ? "vault.create.keep_settings_too_new"
              : "vault.create.keep_settings_hint",
          )}
          value={draft.importKeepSettings}
          disabled={draft.importSettingsTooNew}
          onValueChange={(importKeepSettings) => onChange({ importKeepSettings })}
        />
      ) : null}
      {importKeepBackupsApplies(draft) ? (
        <SwitchRow
          label={t("vault.create.keep_backups", { count: draft.importBackupCount })}
          hint={t("vault.create.keep_backups_hint")}
          value={draft.importKeepBackups}
          onValueChange={(importKeepBackups) => onChange({ importKeepBackups })}
        />
      ) : null}
      {importSourceLines(draft).map((line) => (
        <ImportLineText key={line.key} line={line} />
      ))}
      {importCopiesFolder(draft) && isSafContentUri(draft.importFilePath) ? (
        <ImportLineText
          line={{ key: "vault.create.option.import_folder_dot_note", warning: false }}
        />
      ) : null}
    </View>
  );

  return (
    <View style={styles.fields}>
      <Text style={typography.bodyMuted}>{t("vault.create.source_intro")}</Text>
      <RadioGroup>
        <PolicyRadioOption
          value="scratch"
          checked={draft.source === "scratch"}
          title={t("vault.create.option.scratch")}
          description={t("vault.create.option.scratch_desc")}
          badge="default"
          onSelect={() => chooseSource("scratch")}
        />
        <PolicyRadioOption
          value="import"
          checked={draft.source === "import"}
          attention={importNeedsStep}
          title={t("vault.create.option.import")}
          description={t("vault.create.option.import_desc")}
          footer={importFilePicker}
          onSelect={() => chooseSource("import")}
        />
      </RadioGroup>
      <FieldErrors errors={createVaultErrorsForField(errors, "source")} />
    </View>
  );
}

function CreateVaultIdentityStep({
  draft,
  errors,
  onChange,
  bindFieldRef,
  onFieldFocus,
  onFieldSubmit,
}: StepProps) {
  const { t } = useTranslation();
  const { typography } = useTheme();
  const locked = createVaultSettingsLocked(draft);
  return (
    <View style={styles.fields}>
      <Text style={typography.bodyMuted}>{t("vault.create.identity_intro")}</Text>
      <SettingsLockedNotice draft={draft} />
      <SettingsLockedFields draft={draft}>
        <View style={styles.fields}>
          <FieldLabel>{t("vault.name.label")}</FieldLabel>
          <FieldHint>{t("vault.create.name_help")}</FieldHint>
          <ThemedInput
            ref={bindFieldRef?.("displayName")}
            value={draft.displayName}
            editable={!locked}
            maxLength={VAULT_DISPLAY_NAME_MAX_LENGTH}
            autoCorrect={false}
            spellCheck={false}
            onFocus={() => onFieldFocus?.("displayName")}
            onChangeText={(displayName) => onChange({ displayName })}
            returnKeyType="next"
            submitBehavior="submit"
            onSubmitEditing={() => onFieldSubmit?.("displayName")}
          />
          <DisplayNameFieldError name={draft.displayName} allowEmpty />
          <FieldErrors
            errors={createVaultErrorsForField(errors, "displayName").filter(
              (code) => code === "empty" || code === "duplicate",
            )}
          />
        </View>
      </SettingsLockedFields>
    </View>
  );
}

/** The password step: the `.7z` test (no time limit, its Stop ends it) and the weakness lines. */
interface PasswordTestProps {
  onTestImportPassword?: () => void;
  onStopTestImportPassword?: () => void;
  testingPassword?: boolean;
  passwordTestStartedAt?: number | null;
  /** What is wrong with the new password; empty when nothing is. */
  passwordWeaknesses?: readonly PasswordWeakness[];
}

function CreateVaultPasswordStep({
  draft,
  errors,
  onChange,
  onTestImportPassword,
  onStopTestImportPassword,
  testingPassword = false,
  passwordTestStartedAt = null,
  passwordWeaknesses = [],
  bindFieldRef,
  onFieldFocus,
  onFieldSubmit,
}: StepProps & PasswordTestProps) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  const ownPasswordRef = useRef<TextInput | null>(null);
  const intro = createVaultPasswordIntro(draft);
  const importNote = importNoteLine(draft);
  const setsVaultPassword = createVaultSetsPassword(draft);
  const needsArchivePassword = createVaultImportNeedsArchivePassword(draft);
  /** The vault takes the `.7z`'s password: the weakness lines sit under that field. */
  const sealsWithArchivePassword = needsArchivePassword && draft.vaultPasswordChoice === "archive";
  const ownPasswordMissing = validateCreateVaultStep("password", draft, []).some(
    (code) => code === "password_empty" || code === "password_mismatch",
  );
  const bindPassword = bindFieldRef?.("password");
  const passwordSettings = useOptionalPasswordSettings();
  const [passwordRevealSignal, setPasswordRevealSignal] = useState(0);
  const vaultText = useMemo(
    () => vaultPublicText({ displayName: draft.displayName }),
    [draft.displayName],
  );
  const passwordGen = useGeneratePassword({
    length: passwordSettings.generated_vault_length,
    vaultText,
    avoidPassword: draft.archivePassword,
    onGenerated: (password) => {
      onChange({ password, passwordConfirm: "" });
      setPasswordRevealSignal((count) => count + 1);
    },
  });

  const chooseOwnPassword = () => {
    if (draft.vaultPasswordChoice !== "own") onChange({ vaultPasswordChoice: "own" });
  };

  /** The new vault's own password and its confirmation. */
  const vaultPasswordFields = (
    <View style={styles.fields}>
      <FieldLabelRow
        label={t("vault.create.password")}
        action={
          passwordGen.available ? (
            <GeneratePasswordButton busy={passwordGen.busy} onPress={passwordGen.generate} />
          ) : undefined
        }
      />
      <PasswordInput
        value={draft.password}
        revealSignal={passwordRevealSignal}
        ref={(node) => {
          ownPasswordRef.current = node;
          bindPassword?.(node);
        }}
        autoComplete="password-new"
        onFocus={() => onFieldFocus?.("password")}
        onSubmitEditing={() => onFieldSubmit?.("password")}
        returnKeyType="next"
        submitBehavior="submit"
        onChangeText={(password) => {
          passwordGen.clearFailed();
          onChange({ password });
        }}
      />
      {passwordGen.failed ? <Warning>{t("action.generate_password_failed")}</Warning> : null}
      {setsVaultPassword ? <PasswordWeaknessNotice weaknesses={passwordWeaknesses} /> : null}
      <FieldErrors errors={createVaultErrorsForField(errors, "password")} />
      <FieldLabel>{t("vault.create.password_confirm")}</FieldLabel>
      <PasswordInput
        value={draft.passwordConfirm}
        ref={bindFieldRef?.("passwordConfirm")}
        autoComplete="password-new"
        onFocus={() => onFieldFocus?.("passwordConfirm")}
        onSubmitEditing={() => onFieldSubmit?.("passwordConfirm")}
        returnKeyType="next"
        submitBehavior="submit"
        onChangeText={(passwordConfirm) => onChange({ passwordConfirm })}
      />
      <FieldErrors errors={createVaultErrorsForField(errors, "passwordConfirm")} />
    </View>
  );

  return (
    <View style={styles.fields}>
      <Text style={typography.bodyMuted}>{t(intro.key, intro.params)}</Text>
      <Text style={[typography.bodyMuted, { color: colors.onErrorContainer }]}>
        {t("vault.create.password_loss_warning")}
      </Text>
      {needsArchivePassword ? (
        <>
          <FieldLabel>{t("vault.create.archive_password")}</FieldLabel>
          <PasswordInput
            value={draft.archivePassword}
            ref={bindFieldRef?.("archivePassword")}
            autoComplete="password"
            onFocus={() => onFieldFocus?.("archivePassword")}
            onSubmitEditing={() => onFieldSubmit?.("archivePassword")}
            returnKeyType="next"
            submitBehavior="submit"
            onChangeText={(archivePassword) =>
              onChange({
                archivePassword,
                archivePasswordValidated: false,
                archivePasswordTestFailed: false,
                archivePasswordTestError: null,
              })
            }
          />
          {sealsWithArchivePassword ? (
            <PasswordWeaknessNotice weaknesses={passwordWeaknesses} />
          ) : null}
          <FieldErrors
            errors={createVaultErrorsForField(errors, "archivePassword")}
            testError={draft.archivePasswordTestError}
          />
          <View style={styles.row}>
            {testingPassword ? (
              <>
                <Text style={typography.bodyMuted} accessibilityLiveRegion="polite">
                  {t("vault.create.action.testing_password")}
                </Text>
                <ElapsedTime startedAt={passwordTestStartedAt} layout="inline" />
                <JobStopButton
                  stoppingSince={null}
                  stoppable
                  onStop={() => onStopTestImportPassword?.()}
                />
              </>
            ) : (
              <Button
                label={t("vault.create.action.test_password")}
                variant="ghost"
                disabled={!draft.archivePassword}
                onPress={onTestImportPassword}
              />
            )}
            {draft.archivePasswordValidated ? (
              <Text style={[typography.body, { color: colors.vaultStatusOpen }]}>
                {t("vault.create.password_validated")}
              </Text>
            ) : null}
          </View>
          {draft.archivePasswordValidated && draft.importKeepSettings ? (
            <Text accessibilityRole="alert" style={typography.bodyMuted}>
              {t(
                draft.importCarriesSettings
                  ? "vault.create.password_settings_read"
                  : "vault.create.password_no_settings",
              )}
            </Text>
          ) : null}
          {importNote ? <ImportLineText line={importNote} /> : null}
          <FieldLabel>{t("vault.create.vault_password")}</FieldLabel>
          <RadioGroup>
            <PolicyRadioOption
              value="archive"
              checked={draft.vaultPasswordChoice === "archive"}
              title={t("vault.create.vault_password_archive")}
              description={t("vault.create.vault_password_archive_desc")}
              badge="default"
              onSelect={() => onChange({ vaultPasswordChoice: "archive" })}
            />
            <PolicyRadioOption
              value="own"
              checked={draft.vaultPasswordChoice === "own"}
              title={t("vault.create.vault_password_own")}
              description={t("vault.create.vault_password_own_desc")}
              attention={ownPasswordMissing}
              onSelect={chooseOwnPassword}
              primaryInputRef={ownPasswordRef}
              footer={vaultPasswordFields}
            />
          </RadioGroup>
        </>
      ) : setsVaultPassword ? (
        vaultPasswordFields
      ) : null}
    </View>
  );
}

function CreateVaultGeneralStep({
  draft,
  errors,
  onChange,
  groups = NO_VAULT_GROUPS,
  groupsUnavailable = false,
  includeHidden = false,
  lists,
}: StepProps) {
  const { t } = useTranslation();
  const { typography } = useTheme();
  const creatingGroup = Boolean(draft.groupName.trim());
  const groupSelectValue = draft.groupMode === "existing" ? draft.groupId : "";
  const pickerGroups = groupsForAssignmentPicker(groups, {
    includeHidden,
    selectedGroupId: groupSelectValue,
  });
  const groupOptions = [
    groupAssignmentClearOption(groupSelectValue, t),
    ...pickerGroups.map((group) => ({ value: group.id, label: group.displayName })),
  ];

  return (
    <View style={styles.fields}>
      <Text style={typography.bodyMuted}>{t("vault.create.general_intro")}</Text>
      <SettingsLockedNotice draft={draft} />

      <SettingsAccordionSection title={t("modal.settings.section.kdf")} defaultOpen>
        <SettingsLockedFields draft={draft}>
          <KdfSection
            value={draft.kdf}
            choosesEffort={createVaultMakesNewStore(draft)}
            archiveKdf={draft.archiveKdf}
            onChange={(kdf) => onChange({ kdf })}
          />
        </SettingsLockedFields>
      </SettingsAccordionSection>

      <SettingsAccordionSection title={t("modal.settings.section.backup")} defaultOpen>
        {importKeepBackupsApplies(draft) && draft.importKeepBackups ? (
          <Text style={typography.caption}>
            {t(
              draft.importBackupCount === 1
                ? "vault.create.backup_destination_one"
                : "vault.create.backup_destination",
              { count: draft.importBackupCount },
            )}
          </Text>
        ) : null}
        <SettingsLockedFields draft={draft}>
          {lists ? (
            <VaultSettingsBackupSection
              config={draft.backup}
              lists={lists}
              onChange={(patch) => onChange({ backup: { ...draft.backup, ...patch } })}
            />
          ) : null}
        </SettingsLockedFields>
        <FieldErrors errors={createVaultErrorsForField(errors, "backupFolder")} />
      </SettingsAccordionSection>

      <SettingsAccordionSection title={t("modal.settings.section.auto_close")} defaultOpen>
        <SettingsLockedFields draft={draft}>
          <VaultSettingsAutoCloseSection
            autoClose={draft.auto_close}
            onAutoCloseChange={(patch) =>
              onChange({ auto_close: { ...draft.auto_close, ...patch } })
            }
          />
        </SettingsLockedFields>
      </SettingsAccordionSection>

      <SettingsAccordionSection title={t("modal.settings.section.clipboard")} defaultOpen>
        <SettingsLockedFields draft={draft}>
          <VaultSettingsClipboardSection
            clipboard={draft.clipboard}
            onClipboardChange={(patch) => onChange({ clipboard: { ...draft.clipboard, ...patch } })}
          />
        </SettingsLockedFields>
      </SettingsAccordionSection>

      <SettingsAccordionSection title={t("modal.settings.section.overwriting")} defaultOpen>
        <SettingsLockedFields draft={draft}>
          <VaultSettingsOverwritingSection
            config={draft.security}
            plaintext={draft.storage.mode === "plain_text"}
            onChange={(patch) => onChange({ security: { ...draft.security, ...patch } })}
          />
        </SettingsLockedFields>
      </SettingsAccordionSection>

      <SettingsAccordionSection title={t("vault.group.assignment.section")} defaultOpen>
        <View style={styles.fields}>
          <Text style={typography.bodyMuted}>{t("vault.create.group_intro")}</Text>
          <Select
            label={t("vault.group.assignment.section")}
            value={groupSelectValue}
            options={groupOptions}
            disabled={groupsUnavailable || creatingGroup}
            onChange={(nextId) => {
              if (!nextId) {
                onChange({ groupMode: "none", groupId: "", groupName: "" });
                return;
              }
              onChange({
                groupMode: "existing",
                groupId: nextId,
                groupName: "",
                ...(isHiddenGroup(groups, nextId) ? { hidden: true } : {}),
              });
            }}
          />
          <FieldErrors errors={createVaultErrorsForField(errors, "group")} />
          <FieldLabel>{t("modal.settings.field.group.new_name")}</FieldLabel>
          <ThemedInput
            value={draft.groupName}
            disabled={groupsUnavailable}
            maxLength={VAULT_DISPLAY_NAME_MAX_LENGTH}
            autoCorrect={false}
            spellCheck={false}
            onChangeText={(groupName) => {
              if (groupName.trim()) {
                onChange({ groupMode: "create", groupName });
                return;
              }
              onChange({
                groupMode: draft.groupId ? "existing" : "none",
                groupName: "",
              });
            }}
            placeholder={t("vault.group.create.name_label")}
          />
          <DisplayNameFieldError name={draft.groupName} allowEmpty />
          <FieldHint>{t("vault.create.group_create_help")}</FieldHint>
        </View>
      </SettingsAccordionSection>
    </View>
  );
}

function CreateVaultAdvancedStep({
  draft,
  errors,
  onChange,
  groups = NO_VAULT_GROUPS,
  lists,
}: StepProps) {
  const { t } = useTranslation();
  const { typography } = useTheme();
  const hiddenLocked = draft.groupMode === "existing" && isHiddenGroup(groups, draft.groupId);

  const patchStorage = (patch: Partial<CreateVaultDraft["storage"]>) => {
    onChange({ storage: { ...draft.storage, ...patch } });
  };

  return (
    <View style={styles.fields}>
      <Text style={typography.bodyMuted}>{t("vault.create.advanced_intro")}</Text>
      <FieldHint>{t("vault.create.settings_editable_later")}</FieldHint>
      <SettingsLockedNotice draft={draft} />

      <SettingsAccordionSection title={t("modal.settings.section.vault")}>
        <SettingsLockedFields draft={draft}>
          <View style={styles.fields}>
            <FieldLabel>{t("modal.settings.field.vault.order")}</FieldLabel>
            <FieldHint>{t("modal.settings.field.vault.order_help")}</FieldHint>
            <IntegerInput min={0} value={draft.order} onChange={(order) => onChange({ order })} />
            <SwitchRow
              label={t("modal.settings.field.vault.hidden")}
              hint={
                hiddenLocked
                  ? t("modal.settings.field.vault.hidden_locked_by_group")
                  : t("modal.settings.field.vault.hidden_help")
              }
              value={draft.hidden || hiddenLocked}
              disabled={hiddenLocked}
              onValueChange={(hidden) => onChange({ hidden })}
            />
          </View>
        </SettingsLockedFields>
      </SettingsAccordionSection>

      <SettingsAccordionSection title={t("modal.settings.section.storage")}>
        <SettingsLockedFields draft={draft}>
          <View style={styles.fields}>
            <VaultSettingsStorageSection
              config={draft.storage}
              disabled={!createVaultMakesNewStore(draft)}
              disabledLine={importsVaultCopy(draft) ? t("vault.create.storage_copied") : null}
              onChange={patchStorage}
            />
            <FieldErrors errors={createVaultErrorsForField(errors, "storage")} />
          </View>
        </SettingsLockedFields>
      </SettingsAccordionSection>

      <SettingsAccordionSection title={t("modal.settings.section.unlocked_folder")}>
        <SettingsLockedFields draft={draft}>
          {lists ? (
            <VaultUnlockedFolderSection
              config={draft.unlocked_folder}
              saved={lists.saved.unlocked}
              here={lists.here}
              vaultId={null}
              appUnlocked={lists.app.unlocked_folders}
              plaintext={draft.storage.mode === "plain_text"}
              onChange={(patch) =>
                onChange({ unlocked_folder: { ...draft.unlocked_folder, ...patch } })
              }
            />
          ) : null}
        </SettingsLockedFields>
        <FieldErrors errors={createVaultErrorsForField(errors, "unlockedFolder")} />
      </SettingsAccordionSection>
    </View>
  );
}

const styles = StyleSheet.create({
  fields: { gap: spacing.md },
  row: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: spacing.sm },
  fieldErrors: { gap: 2, marginTop: -spacing.sm },
  locked: { opacity: 0.6 },
  lockedNotice: { borderWidth: 1, borderRadius: 8, padding: spacing.sm },
});
