import { useId, useRef, useState, type ReactNode } from "react";
import { PathField } from "@/components/PathField";
import {
  Button,
  ElapsedTime,
  JobStopButton,
  PasswordInput,
  PasswordWeaknessNotice,
  SwitchRow,
} from "@/components/ui";
import {
  CREATE_VAULT_ARCHIVE_PASSWORD_CLEARED,
  createVaultChoosesStoreSettings,
  createVaultErrorMessage,
  createVaultErrorsForField,
  createVaultImportNeedsArchivePassword,
  createVaultImportNeedsRename,
  createVaultImportSelectionPatch,
  createVaultSetsPassword,
  createVaultSettingsLocked,
  importExtractApplies,
  importExtractEnabled,
  importKeepSettingsApplies,
  importKeepWorkspaceApplies,
  importZipWrapsDocuments,
  isHiddenGroup,
  validateCreateVaultStep,
  NO_VAULT_GROUPS,
  VAULT_DISPLAY_NAME_MAX_LENGTH,
  VAULT_NOTE_MAX_LENGTH,
  VAULT_PASSWORD_HINT_MAX_LENGTH,
  type CreateVaultDraft,
  type CreateVaultStepId,
  type CreateVaultValidationCode,
  type ErrorMessage,
  type PasswordWeakness,
  type VaultGroup,
  type AppBackupFolders,
  type AppUnlockedFolders,
  type DeviceGroups,
  type HereDevice,
} from "@upriv/shared";
import type { CreateVaultStepFocusProps } from "@upriv/shared/react";
import { useCreateVaultService } from "@/platform/services";
import { useTranslation, type I18nKey } from "@/i18n";
import {
  DisplayNameFieldError,
  PolicyRadioOption,
  IntegerInput,
  settingsControlClass,
  SettingsField,
  SettingsFormGrid,
  VaultSettingsBackupSection,
  VaultSettingsCloseSection,
  VaultSettingsGroupSection,
  VaultSettingsKdfSection,
  VaultSettingsOverwritingSection,
  VaultSettingsSection,
  VaultSettingsStorageSection,
  VaultSettingsUnlockedFolderSection,
} from "@/components/settings";
import { desktopErrorI18nKey } from "@/lib/errorMessages";

interface StepProps extends Partial<CreateVaultStepFocusProps> {
  draft: CreateVaultDraft;
  errors: readonly CreateVaultValidationCode[];
  onChange: (patch: Partial<CreateVaultDraft>) => void;
  /** Existing groups for deferred assignment on the General step. */
  groups?: readonly VaultGroup[];
  /** Show hidden groups in the assignment picker (same toggle as the vault list). */
  includeHidden?: boolean;
  /** This device: the steps edit its groups of the vault's folder lists. */
  here?: HereDevice | null;
  /** The app's unlocked folders: what Use the app's means for a new vault. */
  appUnlocked?: AppUnlockedFolders;
  /** The app's backup folders: what Use the app's means for a new vault. */
  appBackups?: AppBackupFolders;
  /** Display names already on the vault list, so a picked file can take `name 2`. */
  existingDisplayNames?: readonly string[];
}

/**
 * A new vault has no lists saved yet: every row of the draft, carried ones
 * too, is checked against the path rules.
 */
const NOTHING_SAVED: DeviceGroups<never> = {};

let importPickGeneration = 0;

export function invalidateImportPicks(): void {
  importPickGeneration += 1;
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
  if (errors.length === 0) return null;

  return (
    <div role="alert" className="space-y-0.5">
      {errors.map((code) => {
        const message = createVaultErrorMessage(code, testError);
        return (
          <p key={code} className="text-xs text-on-error-container">
            {t(message.key, message.params)}
          </p>
        );
      })}
    </div>
  );
}

/** Says why fields are locked and where to go. Shows only while they are. */
function SettingsLockedNotice({ draft }: { draft: CreateVaultDraft }) {
  const { t } = useTranslation();
  if (!createVaultSettingsLocked(draft)) return null;
  return (
    <p
      role="status"
      className="rounded-lg border border-[var(--vault-status-recovery)] px-3 py-2 text-sm leading-relaxed text-on-surface"
    >
      {t("vault.create.settings_locked")}
    </p>
  );
}

/**
 * Inputs a `.7z` may fill. They lock until its password test passes; the step
 * and the section around them stay open. Disabling the fieldset reaches every
 * control in it, keyboard included.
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
    <fieldset disabled={locked} className={locked ? "min-w-0 opacity-60" : "min-w-0"}>
      {children}
    </fieldset>
  );
}

function CreateVaultSourceStep({ draft, errors, onChange, existingDisplayNames = [] }: StepProps) {
  const { t } = useTranslation();
  const createVaultService = useCreateVaultService();
  const sourceGroup = useId();
  /** Why the last pick failed; `null` once a pick answers. */
  const [pickError, setPickError] = useState<I18nKey | null>(null);

  const applyPicked = (picked: { path: string; fileName: string; shape: "file" | "directory" }) => {
    onChange(createVaultImportSelectionPatch(picked, draft.importFilePath, existingDisplayNames));
  };

  const acceptPicked = (
    generation: number,
    picked: { path: string; fileName: string } | null,
    shape: "file" | "directory",
  ) => {
    if (!picked || generation !== importPickGeneration) return;
    applyPicked({ ...picked, shape });
  };

  const pickFailed = (error: unknown) =>
    setPickError(desktopErrorI18nKey(error, "error.unexpected"));

  const handleImportFile = () => {
    const generation = importPickGeneration;
    setPickError(null);
    void createVaultService
      .selectImportPackageForProbe(t("vault.import.pick_file_title"))
      .then((picked) => acceptPicked(generation, picked, "file"), pickFailed);
  };

  const handleImportFolder = () => {
    const generation = importPickGeneration;
    setPickError(null);
    void createVaultService
      .selectImportFolder?.(t("vault.import.pick_folder_title"))
      .then((picked) => acceptPicked(generation, picked, "directory"), pickFailed);
  };

  const showExtract = importExtractApplies(draft);
  const extractOn = importExtractEnabled(draft);
  const archiveName = draft.importFileName.trim().toLowerCase();
  // Import chosen and still missing a usable file or folder (not while a zip is being read).
  const importNeedsStep =
    draft.source === "import" &&
    validateCreateVaultStep("source", draft, []).some((code) => code !== "import_zip_pending");

  const importFilePicker = (
    <div className="space-y-2">
      <PathField
        value={draft.source === "import" ? draft.importFileName : ""}
        openPath={draft.source === "import" ? draft.importFilePath : ""}
        readOnly
        label={t("vault.create.option.import")}
        placeholder={t("vault.create.import_file_placeholder")}
      />
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="secondary" size="md" onClick={handleImportFile}>
          {t("vault.create.action.choose_file")}
        </Button>
        {createVaultService.selectImportFolder ? (
          <Button type="button" variant="ghost" size="md" onClick={handleImportFolder}>
            {t("vault.create.action.choose_folder")}
          </Button>
        ) : null}
      </div>
      {pickError ? (
        <p role="alert" className="text-xs text-on-error-container">
          {t(pickError)}
        </p>
      ) : null}
      {showExtract ? (
        <SwitchRow
          checked={draft.importExtract}
          label={t("vault.create.extract")}
          hint={t("vault.create.extract_hint")}
          onChange={(importExtract) =>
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
          checked={draft.importKeepWorkspace}
          label={t("vault.create.keep_workspace")}
          hint={t("vault.create.keep_workspace_hint")}
          onChange={(importKeepWorkspace) => onChange({ importKeepWorkspace })}
        />
      ) : null}
      {importKeepSettingsApplies(draft) ? (
        <SwitchRow
          checked={draft.importKeepSettings}
          label={t("vault.create.keep_settings")}
          hint={t("vault.create.keep_settings_hint")}
          onChange={(importKeepSettings) => onChange({ importKeepSettings })}
        />
      ) : null}
      {draft.source === "import" && draft.importShape === "directory" ? (
        <p className="text-xs text-on-surface-variant">
          {t("vault.create.option.import_folder_note")}
        </p>
      ) : null}
      {extractOn && archiveName.endsWith(".7z") ? (
        <p role="alert" className="text-xs text-on-error-container">
          {t("vault.create.option.import_7z_warn")}
        </p>
      ) : null}
      {extractOn && draft.zipLayout === "files" ? (
        <p role="alert" className="text-xs text-on-error-container">
          {t(
            draft.importCarriesSettings && draft.importKeepSettings
              ? "vault.create.option.import_plain_zip_note"
              : "vault.create.option.import_files_zip_note",
          )}
        </p>
      ) : null}
    </div>
  );

  return (
    <SettingsFormGrid>
      <p className="text-sm text-on-surface-variant">{t("vault.create.source_intro")}</p>
      <div role="radiogroup" aria-label={t("vault.create.source_title")} className="grid gap-2">
        <PolicyRadioOption
          groupName={sourceGroup}
          value="scratch"
          checked={draft.source === "scratch"}
          title={t("vault.create.option.scratch")}
          description={t("vault.create.option.scratch_desc")}
          badge="default"
          onSelect={() => {
            invalidateImportPicks();
            onChange({
              source: "scratch",
              importFileName: "",
              importFilePath: "",
              importKind: "file",
              importShape: "file",
              importExtract: true,
              zipLayout: null,
              importZipRejected: false,
              importZipProbeFailed: false,
              ...CREATE_VAULT_ARCHIVE_PASSWORD_CLEARED,
            });
          }}
        />
        <PolicyRadioOption
          groupName={sourceGroup}
          value="import"
          checked={draft.source === "import"}
          attention={importNeedsStep}
          title={t("vault.create.option.import")}
          description={t("vault.create.option.import_desc")}
          footer={importFilePicker}
          onSelect={() => {
            if (draft.source === "import") return;
            invalidateImportPicks();
            onChange({
              source: "import",
              importFileName: "",
              importFilePath: "",
              importKind: "file",
              importShape: "file",
              importExtract: true,
              zipLayout: null,
              importZipRejected: false,
              importZipProbeFailed: false,
              password: "",
              passwordConfirm: "",
              ...CREATE_VAULT_ARCHIVE_PASSWORD_CLEARED,
            });
          }}
        />
      </div>
      <FieldErrors errors={createVaultErrorsForField(errors, "source")} />
    </SettingsFormGrid>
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
  const nameId = useId();
  const noteId = useId();
  const importNeedsRename = createVaultImportNeedsRename(draft);

  return (
    <SettingsFormGrid>
      <p className="text-sm text-on-surface-variant">{t("vault.create.identity_intro")}</p>
      {importNeedsRename ? (
        <p className="text-sm leading-relaxed text-on-surface-variant">
          {t("vault.import.rename_prompt")}
        </p>
      ) : null}
      <SettingsLockedNotice draft={draft} />
      <SettingsLockedFields draft={draft}>
        <SettingsFormGrid>
          <SettingsField
            label={importNeedsRename ? t("vault.import.suggested_name") : t("vault.name.label")}
            htmlFor={nameId}
          >
            <input
              id={nameId}
              ref={bindFieldRef?.("displayName")}
              type="text"
              value={draft.displayName}
              maxLength={VAULT_DISPLAY_NAME_MAX_LENGTH}
              onFocus={() => onFieldFocus?.("displayName")}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  onFieldSubmit?.("displayName");
                }
              }}
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => onChange({ displayName: e.target.value })}
              className={settingsControlClass}
            />
            <DisplayNameFieldError name={draft.displayName} allowEmpty />
            <FieldErrors
              errors={createVaultErrorsForField(errors, "displayName").filter(
                (code) => code === "empty" || code === "duplicate",
              )}
            />
          </SettingsField>
          <SettingsField
            label={t("vault.create.note")}
            htmlFor={noteId}
            hint={t("vault.create.note_help", { max: VAULT_NOTE_MAX_LENGTH })}
          >
            <textarea
              id={noteId}
              ref={bindFieldRef?.("note")}
              value={draft.note}
              maxLength={VAULT_NOTE_MAX_LENGTH}
              rows={3}
              onFocus={() => onFieldFocus?.("note")}
              onChange={(e) => onChange({ note: e.target.value })}
              className={[settingsControlClass, "resize-y"].join(" ")}
            />
          </SettingsField>
        </SettingsFormGrid>
      </SettingsLockedFields>
    </SettingsFormGrid>
  );
}

/** The password step: the `.7z` test (no time limit, its Stop ends it) and the weakness line. */
interface PasswordTestProps {
  onTestImportPassword?: () => void;
  onStopTestImportPassword?: () => void;
  testingPassword?: boolean;
  passwordTestStartedAt?: number | null;
  /** What is wrong with the new password; `null` when nothing is. */
  passwordWeakness?: PasswordWeakness | null;
}

function CreateVaultPasswordStep({
  draft,
  errors,
  onChange,
  onTestImportPassword,
  onStopTestImportPassword,
  testingPassword = false,
  passwordTestStartedAt = null,
  passwordWeakness = null,
  bindFieldRef,
  onFieldFocus,
  onFieldSubmit,
}: StepProps & PasswordTestProps) {
  const { t } = useTranslation();
  const archivePasswordId = useId();
  const passwordId = useId();
  const weaknessId = useId();
  const confirmId = useId();
  const hintId = useId();
  const choiceGroup = useId();
  const choiceLabelId = useId();
  const ownPasswordRef = useRef<HTMLInputElement | null>(null);
  const isImport = draft.source === "import";
  const wrapsDocuments = importZipWrapsDocuments(draft);
  const setsVaultPassword = createVaultSetsPassword(draft);
  const needsArchivePassword = createVaultImportNeedsArchivePassword(draft);
  /** The vault takes the `.7z`'s password: the weakness line sits under that field. */
  const sealsWithArchivePassword = needsArchivePassword && draft.vaultPasswordChoice === "archive";
  const ownPasswordMissing = validateCreateVaultStep("password", draft, []).some(
    (code) => code === "password_empty" || code === "password_mismatch",
  );
  const hintLocked = createVaultSettingsLocked(draft);
  const bindPassword = bindFieldRef?.("password");

  const chooseOwnPassword = () => {
    if (draft.vaultPasswordChoice !== "own") onChange({ vaultPasswordChoice: "own" });
    // The card is a label for the radio, so its click focuses the radio after
    // this handler; the fields enable with the render that marks the choice.
    window.setTimeout(() => ownPasswordRef.current?.focus(), 0);
  };

  /** The new vault's own password and its confirmation. */
  const vaultPasswordFields = (
    <SettingsFormGrid>
      <SettingsField label={t("vault.create.password")} htmlFor={passwordId}>
        <PasswordInput
          id={passwordId}
          ref={(node) => {
            ownPasswordRef.current = node;
            bindPassword?.(node);
          }}
          value={draft.password}
          autoComplete="new-password"
          aria-describedby={setsVaultPassword ? weaknessId : undefined}
          onFocus={() => onFieldFocus?.("password")}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              onFieldSubmit?.("password");
            }
          }}
          onChange={(e) => onChange({ password: e.target.value })}
          inputClassName={settingsControlClass}
        />
        {setsVaultPassword ? (
          <PasswordWeaknessNotice id={weaknessId} weakness={passwordWeakness} />
        ) : null}
        <FieldErrors errors={createVaultErrorsForField(errors, "password")} />
      </SettingsField>
      <SettingsField label={t("vault.create.password_confirm")} htmlFor={confirmId}>
        <PasswordInput
          id={confirmId}
          ref={bindFieldRef?.("passwordConfirm")}
          value={draft.passwordConfirm}
          autoComplete="new-password"
          onFocus={() => onFieldFocus?.("passwordConfirm")}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              onFieldSubmit?.("passwordConfirm");
            }
          }}
          onChange={(e) => onChange({ passwordConfirm: e.target.value })}
          inputClassName={settingsControlClass}
        />
        <FieldErrors errors={createVaultErrorsForField(errors, "passwordConfirm")} />
      </SettingsField>
    </SettingsFormGrid>
  );

  return (
    <SettingsFormGrid>
      <p className="text-sm text-on-surface-variant">
        {wrapsDocuments
          ? t("vault.create.password_files_intro")
          : needsArchivePassword
            ? t("vault.create.password_import_intro")
            : setsVaultPassword
              ? isImport
                ? t("vault.create.password_wrap_intro")
                : t("vault.create.password_scratch_intro")
              : t("vault.create.password_import_copy_intro")}
      </p>
      {needsArchivePassword ? (
        <>
          <SettingsField label={t("vault.create.archive_password")} htmlFor={archivePasswordId}>
            <PasswordInput
              id={archivePasswordId}
              ref={bindFieldRef?.("archivePassword")}
              value={draft.archivePassword}
              autoComplete="current-password"
              aria-describedby={sealsWithArchivePassword ? weaknessId : undefined}
              onFocus={() => onFieldFocus?.("archivePassword")}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  onFieldSubmit?.("archivePassword");
                }
              }}
              onChange={(e) =>
                onChange({
                  archivePassword: e.target.value,
                  archivePasswordValidated: false,
                  archivePasswordTestFailed: false,
                  archivePasswordTestError: null,
                })
              }
              inputClassName={settingsControlClass}
            />
            {sealsWithArchivePassword ? (
              <PasswordWeaknessNotice id={weaknessId} weakness={passwordWeakness} />
            ) : null}
            <FieldErrors
              errors={createVaultErrorsForField(errors, "archivePassword")}
              testError={draft.archivePasswordTestError}
            />
          </SettingsField>
          <div className="flex flex-wrap items-center gap-2">
            {testingPassword ? (
              <>
                <span className="text-sm text-on-surface-variant" role="status">
                  {t("vault.create.action.testing_password")}
                </span>
                <ElapsedTime startedAt={passwordTestStartedAt} layout="inline" />
                <JobStopButton
                  stoppingSince={null}
                  stoppable
                  onStop={() => onStopTestImportPassword?.()}
                />
              </>
            ) : (
              <Button
                type="button"
                variant="secondary"
                size="md"
                disabled={!draft.archivePassword.trim()}
                onClick={onTestImportPassword}
              >
                {t("vault.create.action.test_password")}
              </Button>
            )}
            {draft.archivePasswordValidated ? (
              <span className="text-sm text-vault-open">
                {t("vault.create.password_validated")}
              </span>
            ) : null}
          </div>
          {draft.archivePasswordValidated && draft.importKeepSettings ? (
            <p role="status" className="text-sm leading-relaxed text-on-surface-variant">
              {t(
                draft.importCarriesSettings
                  ? "vault.create.password_settings_read"
                  : "vault.create.password_no_settings",
              )}
            </p>
          ) : null}
          <div className="min-w-0 space-y-1.5">
            <p id={choiceLabelId} className="text-sm font-medium text-on-surface">
              {t("vault.create.vault_password")}
            </p>
            <div role="radiogroup" aria-labelledby={choiceLabelId} className="grid gap-2">
              <PolicyRadioOption
                groupName={choiceGroup}
                value="archive"
                checked={draft.vaultPasswordChoice === "archive"}
                title={t("vault.create.vault_password_archive")}
                description={t("vault.create.vault_password_archive_desc")}
                badge="default"
                onSelect={() => onChange({ vaultPasswordChoice: "archive" })}
              />
              <PolicyRadioOption
                groupName={choiceGroup}
                value="own"
                checked={draft.vaultPasswordChoice === "own"}
                title={t("vault.create.vault_password_own")}
                description={t("vault.create.vault_password_own_desc")}
                attention={ownPasswordMissing}
                onSelect={chooseOwnPassword}
                footer={vaultPasswordFields}
              />
            </div>
          </div>
        </>
      ) : setsVaultPassword ? (
        vaultPasswordFields
      ) : null}
      <SettingsField
        label={t("vault.create.password_hint")}
        htmlFor={hintId}
        hint={t(
          hintLocked ? "vault.create.password_hint_locked" : "vault.create.password_hint_help",
        )}
      >
        <input
          id={hintId}
          ref={bindFieldRef?.("passwordHint")}
          type="text"
          value={draft.passwordHint}
          disabled={hintLocked}
          maxLength={VAULT_PASSWORD_HINT_MAX_LENGTH}
          onFocus={() => onFieldFocus?.("passwordHint")}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              onFieldSubmit?.("passwordHint");
            }
          }}
          onChange={(e) => onChange({ passwordHint: e.target.value })}
          className={settingsControlClass}
        />
      </SettingsField>
    </SettingsFormGrid>
  );
}

function CreateVaultGeneralStep({
  draft,
  errors,
  onChange,
  groups = NO_VAULT_GROUPS,
  includeHidden = false,
  here = null,
  appBackups,
}: StepProps) {
  const { t } = useTranslation();
  return (
    <div className="space-y-1.5 sm:space-y-2">
      <p className="text-sm text-on-surface-variant">{t("vault.create.general_intro")}</p>
      <SettingsLockedNotice draft={draft} />

      <VaultSettingsSection title={t("modal.settings.section.kdf")} defaultOpen>
        <SettingsLockedFields draft={draft}>
          <VaultSettingsKdfSection
            value={draft.kdf}
            choosesEffort={createVaultChoosesStoreSettings(draft)}
            archiveKdf={draft.archiveKdf}
            onChange={(kdf) => onChange({ kdf })}
          />
        </SettingsLockedFields>
      </VaultSettingsSection>

      <VaultSettingsSection title={t("modal.settings.section.backup")} defaultOpen>
        <SettingsLockedFields draft={draft}>
          {appBackups ? (
            <VaultSettingsBackupSection
              config={draft.backup}
              saved={NOTHING_SAVED}
              here={here}
              vaultId={null}
              appBackups={appBackups}
              onChange={(patch) => onChange({ backup: { ...draft.backup, ...patch } })}
            />
          ) : null}
        </SettingsLockedFields>
        <FieldErrors errors={createVaultErrorsForField(errors, "backupFolder")} />
      </VaultSettingsSection>

      <VaultSettingsSection title={t("modal.settings.section.auto_close")} defaultOpen>
        <SettingsLockedFields draft={draft}>
          <VaultSettingsCloseSection
            autoClose={draft.auto_close}
            onAutoCloseChange={(patch) =>
              onChange({ auto_close: { ...draft.auto_close, ...patch } })
            }
          />
        </SettingsLockedFields>
      </VaultSettingsSection>

      <VaultSettingsSection title={t("modal.settings.section.overwriting")} defaultOpen>
        <SettingsLockedFields draft={draft}>
          <VaultSettingsOverwritingSection
            config={draft.security}
            plaintext={draft.storage.mode === "upriv_plain"}
            onChange={(patch) => onChange({ security: { ...draft.security, ...patch } })}
          />
        </SettingsLockedFields>
      </VaultSettingsSection>

      <VaultSettingsSection title={t("vault.group.assignment.section")} defaultOpen>
        <VaultSettingsGroupSection
          groups={groups}
          includeHidden={includeHidden}
          selectedGroupId={draft.groupMode === "existing" ? draft.groupId : ""}
          newGroupName={draft.groupName}
          onSelectedGroupIdChange={(nextId) => {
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
          onNewGroupNameChange={(groupName) => {
            if (groupName.trim()) {
              onChange({ groupMode: "create", groupName });
              return;
            }
            onChange({
              groupMode: draft.groupId ? "existing" : "none",
              groupName: "",
            });
          }}
        />
        <FieldErrors errors={createVaultErrorsForField(errors, "group")} />
      </VaultSettingsSection>
    </div>
  );
}

function CreateVaultAdvancedStep({
  draft,
  errors,
  onChange,
  groups = NO_VAULT_GROUPS,
  here = null,
  appUnlocked,
}: StepProps) {
  const { t } = useTranslation();
  const orderId = useId();
  const hiddenId = useId();
  const hiddenLocked = draft.groupMode === "existing" && isHiddenGroup(groups, draft.groupId);
  /** A copied store keeps the storage value sealed in it. */
  const choosesStoreSettings = createVaultChoosesStoreSettings(draft);

  return (
    <div className="space-y-1.5 sm:space-y-2">
      <p className="text-sm text-on-surface-variant">{t("vault.create.advanced_intro")}</p>
      <p className="text-sm leading-relaxed text-on-surface-variant">
        {t("vault.create.settings_editable_later")}
      </p>
      <SettingsLockedNotice draft={draft} />

      <VaultSettingsSection title={t("modal.settings.section.vault")}>
        <SettingsLockedFields draft={draft}>
          <SettingsFormGrid>
            <SettingsField
              label={t("modal.settings.field.vault.order")}
              hint={t("modal.settings.field.vault.order_help")}
              htmlFor={orderId}
            >
              <IntegerInput
                id={orderId}
                min={0}
                value={draft.order}
                onChange={(order) => onChange({ order })}
                className={[settingsControlClass, "font-mono tabular-nums"].join(" ")}
              />
            </SettingsField>
            <SwitchRow
              id={hiddenId}
              checked={draft.hidden || hiddenLocked}
              disabled={hiddenLocked}
              onChange={(hidden) => onChange({ hidden })}
              label={t("modal.settings.field.vault.hidden")}
              hint={
                hiddenLocked
                  ? t("modal.settings.field.vault.hidden_locked_by_group")
                  : t("modal.settings.field.vault.hidden_help")
              }
            />
          </SettingsFormGrid>
        </SettingsLockedFields>
      </VaultSettingsSection>

      <VaultSettingsSection title={t("modal.settings.section.storage")}>
        <SettingsLockedFields draft={draft}>
          <VaultSettingsStorageSection
            config={draft.storage}
            disabled={!choosesStoreSettings}
            disabledLine={choosesStoreSettings ? null : t("vault.create.storage_copied")}
            onChange={(patch) => onChange({ storage: { ...draft.storage, ...patch } })}
          />
        </SettingsLockedFields>
        <FieldErrors errors={createVaultErrorsForField(errors, "storage")} />
      </VaultSettingsSection>

      <VaultSettingsSection title={t("modal.settings.section.unlocked_folder")}>
        <SettingsLockedFields draft={draft}>
          {appUnlocked ? (
            <VaultSettingsUnlockedFolderSection
              config={draft.unlocked_folder}
              saved={{ ...draft.unlocked_folder, devices: NOTHING_SAVED }}
              here={here}
              vaultId={null}
              appUnlocked={appUnlocked}
              plaintext={draft.storage.mode === "upriv_plain"}
              showUnchosen={false}
              onChange={(patch) =>
                onChange({ unlocked_folder: { ...draft.unlocked_folder, ...patch } })
              }
            />
          ) : null}
        </SettingsLockedFields>
        <FieldErrors errors={createVaultErrorsForField(errors, "unlockedFolder")} />
      </VaultSettingsSection>
    </div>
  );
}
