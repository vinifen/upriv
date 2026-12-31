import { useId, useMemo, useState, type ReactNode, type Ref } from "react";
import { PathField } from "@/components/PathField";
import {
  Button,
  ElapsedTime,
  GeneratePasswordButton,
  JobStopButton,
  PasswordInput,
  PasswordWeaknessNotice,
  SwitchRow,
} from "@/components/ui";
import { useOptionalPasswordSettings } from "@/features/app/settings";
import { useGeneratePassword } from "@/hooks/useGeneratePassword";
import {
  CREATE_VAULT_ARCHIVE_PASSWORD_CLEARED,
  createVaultErrorMessage,
  createVaultErrorsForField,
  createVaultFirstSectionWith,
  createVaultSectionHas,
  createVaultSectionSummary,
  createVaultVisibility,
  createVaultImportNeedsArchivePassword,
  createVaultImportSelectionPatch,
  createVaultMakesNewStore,
  createVaultPasswordIntro,
  createVaultSetsPassword,
  createVaultSettingsLocked,
  createVaultSourcePatch,
  importExtractApplies,
  importKeepBackupsApplies,
  importKeepSettingsApplies,
  importKeepWorkspaceApplies,
  importNoteLine,
  importPending,
  importSourceLines,
  importsVaultCopy,
  importVaultOnlyApplies,
  validateCreateVaultStep,
  vaultNameMessage,
  vaultPublicText,
  NO_VAULT_GROUPS,
  VAULT_DISPLAY_NAME_MAX_LENGTH,
  type CreateVaultDraft,
  type CreateVaultImportShape,
  type CreateVaultSectionId,
  type CreateVaultSource,
  type CreateVaultStepId,
  type CreateVaultValidationCode,
  type ErrorMessage,
  type ImportLine,
  type PasswordWeakness,
  type TakenVaultName,
  type VaultGroup,
  type AppBackupFolders,
  type AppUnlockedFolders,
  type DeviceGroups,
  type HereDevice,
} from "@upriv/shared";
import {
  useOpenOnProblem,
  useOperationLimit,
  type CreateVaultStepFocusProps,
} from "@upriv/shared/react";
import { useCreateVaultService } from "@/platform/services";
import { useTranslation, type I18nKey } from "@/i18n";
import {
  FieldProblem,
  PolicyRadioOption,
  settingsControlClass,
  SettingsField,
  SettingsFormGrid,
  VaultFileManagerFields,
  VaultListFields,
  VaultSettingsBackupSection,
  VaultSettingsClipboardSection,
  VaultSettingsCloseSection,
  VaultSettingsGroupSection,
  VaultSettingsKdfSection,
  VaultSettingsOverwritingSection,
  VaultSettingsSection,
  VaultSettingsStorageSection,
  VaultSettingsUnlockedFolderSection,
  type UnlockedFolderDriver,
} from "@/components/settings";
import { desktopErrorI18nKey } from "@/lib/errorMessages";

interface StepProps extends Partial<CreateVaultStepFocusProps> {
  draft: CreateVaultDraft;
  /** The names the vault cannot take. */
  takenNames: readonly TakenVaultName[];
  /** What the step still misses, shown or not: a section with one of these opens by itself. */
  problems: readonly CreateVaultValidationCode[];
  /** The problems to show. */
  errors: readonly CreateVaultValidationCode[];
  /** Counts the refused presses on Create: each opens every section that holds a problem. */
  refusedCreates?: number;
  /** The first problem on the Settings step, which a refused Create brings into view. */
  problemRef?: Ref<HTMLDivElement>;
  onChange: (patch: Partial<CreateVaultDraft>) => void;
  /** Existing groups for deferred assignment on the Settings step. */
  groups?: readonly VaultGroup[];
  /** The groups did not load: the group fields stay off. */
  groupsUnavailable?: boolean;
  /** Show hidden groups in the assignment picker (same toggle as the vault list). */
  includeHidden?: boolean;
  /** This device: the steps edit its groups of the vault's folder lists. */
  here?: HereDevice | null;
  /** The app's unlocked folders: what As App settings means for a new vault. */
  appUnlocked?: AppUnlockedFolders;
  driver?: UnlockedFolderDriver;
  /** The app's backup folders: what As App settings means for a new vault. */
  appBackups?: AppBackupFolders;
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
    case "name":
      return <CreateVaultNameStep {...props} />;
    case "password":
      return <CreateVaultPasswordStep {...props} />;
    case "settings":
      return <CreateVaultSettingsStep {...props} />;
    default:
      return null;
  }
}

const SECTION_TITLES: Record<CreateVaultSectionId, I18nKey> = {
  kdf: "modal.vault_settings.section.kdf",
  backup: "modal.vault_settings.section.backup",
  storage: "modal.vault_settings.section.storage",
  unlocked_folder: "modal.vault_settings.section.unlocked_folder",
  auto_close: "modal.vault_settings.section.auto_close",
  clipboard: "modal.vault_settings.section.clipboard",
  list: "vault.create.section.list",
  file_manager: "vault.create.section.file_manager",
  overwriting: "modal.vault_settings.section.overwriting",
};

/** A section, with its choice on the header. It opens by itself on a problem inside it. */
function CreateVaultSection({
  id,
  form,
  children,
}: {
  id: CreateVaultSectionId;
  form: StepProps;
  children: ReactNode;
}) {
  const { t, locale } = useTranslation();
  const { draft, problems, errors, refusedCreates = 0, groups = NO_VAULT_GROUPS } = form;
  const [open, setOpen] = useOpenOnProblem(createVaultSectionHas(id, problems), refusedCreates);
  return (
    <VaultSettingsSection
      title={t(SECTION_TITLES[id])}
      summary={createVaultSectionSummary(id, draft, { problems, errors, groups, locale, t })}
      open={open}
      onOpenChange={setOpen}
    >
      {children}
    </VaultSettingsSection>
  );
}

function FieldErrors({
  errors,
  testError = null,
  boxRef,
}: {
  errors: readonly CreateVaultValidationCode[];
  /** Why the `.7z` password test could not tell. */
  testError?: ErrorMessage | null;
  boxRef?: Ref<HTMLDivElement>;
}) {
  const { t } = useTranslation();
  if (errors.length === 0) return null;

  return (
    <div ref={boxRef} role="alert" className="scroll-mb-6 space-y-0.5">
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

/** A line about the chosen file or folder. */
function ImportLineText({ line }: { line: ImportLine }) {
  const { t } = useTranslation();
  return (
    <p
      role={line.warning ? "alert" : "status"}
      className={
        line.warning ? "text-xs text-on-error-container" : "text-xs text-on-surface-variant"
      }
    >
      {t(line.key, line.params)}
    </p>
  );
}

function CreateVaultSourceStep({ draft, errors, onChange }: StepProps) {
  const { t } = useTranslation();
  const createVaultService = useCreateVaultService();
  const sourceGroup = useId();
  /** Why the last pick failed; `null` once a pick answers. */
  const [pickError, setPickError] = useState<I18nKey | null>(null);
  const { visible: checkingShows } = useOperationLimit(importPending(draft));

  const chooseSource = (source: CreateVaultSource) => {
    if (draft.source === source) return;
    invalidateImportPicks();
    setPickError(null);
    onChange(createVaultSourcePatch(source));
  };

  /** Take what a picker answers, unless the window moved on meanwhile. */
  const acceptPick = (
    pick: Promise<{ path: string; fileName: string } | null> | undefined,
    shape: CreateVaultImportShape,
  ) => {
    const generation = importPickGeneration;
    setPickError(null);
    void pick?.then(
      (picked) => {
        if (!picked || generation !== importPickGeneration) return;
        onChange(createVaultImportSelectionPatch({ ...picked, shape }));
      },
      (error: unknown) => {
        if (generation !== importPickGeneration) return;
        setPickError(desktopErrorI18nKey(error, "error.unexpected"));
      },
    );
  };

  const handleImportFile = () =>
    acceptPick(
      createVaultService.selectImportPackageForProbe(t("vault.import.pick_file_title")),
      "file",
    );

  const handleImportFolder = () =>
    acceptPick(
      createVaultService.selectImportFolder?.(t("vault.import.pick_folder_title")),
      "directory",
    );

  // Import chosen and still missing a usable file or folder (not while core looks into it).
  const importNeedsStep =
    draft.source === "import" &&
    validateCreateVaultStep("source", draft, []).some((code) => code !== "import_pending");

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
      {checkingShows ? (
        <p role="status" className="text-xs text-on-surface-variant">
          {t("vault.create.error.import_pending")}
        </p>
      ) : null}
      {importVaultOnlyApplies(draft) ? (
        <SwitchRow
          checked={draft.importVaultOnly}
          label={t("vault.create.vault_only")}
          hint={t(
            draft.importOtherItems === 1
              ? "vault.create.vault_only_hint_one"
              : "vault.create.vault_only_hint",
            { count: draft.importOtherItems },
          )}
          onChange={(importVaultOnly) =>
            onChange({ importVaultOnly, password: "", passwordConfirm: "" })
          }
        />
      ) : null}
      {importExtractApplies(draft) ? (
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
          disabled={draft.importSettingsTooNew}
          label={t("vault.create.keep_settings")}
          hint={t(
            draft.importSettingsTooNew
              ? "vault.create.keep_settings_too_new"
              : "vault.create.keep_settings_hint",
          )}
          onChange={(importKeepSettings) => onChange({ importKeepSettings })}
        />
      ) : null}
      {importKeepBackupsApplies(draft) ? (
        <SwitchRow
          checked={draft.importKeepBackups}
          label={t("vault.create.keep_backups", { count: draft.importBackupCount })}
          hint={t("vault.create.keep_backups_hint")}
          onChange={(importKeepBackups) => onChange({ importKeepBackups })}
        />
      ) : null}
      {importSourceLines(draft).map((line) => (
        <ImportLineText key={line.key} line={line} />
      ))}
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
          onSelect={() => chooseSource("scratch")}
        />
        <PolicyRadioOption
          groupName={sourceGroup}
          value="import"
          checked={draft.source === "import"}
          attention={importNeedsStep}
          title={t("vault.create.option.import")}
          description={t("vault.create.option.import_desc")}
          footer={importFilePicker}
          onSelect={() => chooseSource("import")}
        />
      </div>
      <FieldErrors errors={createVaultErrorsForField(errors, "source")} />
    </SettingsFormGrid>
  );
}

function CreateVaultNameStep({
  draft,
  takenNames,
  errors,
  onChange,
  bindFieldRef,
  onFieldFocus,
  onFieldSubmit,
}: StepProps) {
  const { t } = useTranslation();
  const nameId = useId();
  // Until the person moves on, a blank name is one they have not typed yet.
  const nameProblem = draft.displayName.trim()
    ? vaultNameMessage(draft.displayName, takenNames)
    : null;

  return (
    <SettingsFormGrid>
      <p className="text-sm text-on-surface-variant">{t("vault.create.name_intro")}</p>
      <SettingsLockedNotice draft={draft} />
      <SettingsLockedFields draft={draft}>
        <SettingsFormGrid>
          <SettingsField
            label={t("vault.name.label")}
            htmlFor={nameId}
            hint={t("vault.create.name_help")}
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
            <FieldProblem problem={nameProblem} />
            <FieldErrors errors={errors.filter((code) => code === "empty")} />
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
  /** What is wrong with the `.7z`'s own password, once its test passed. */
  archivePasswordWeakness?: PasswordWeakness | null;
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
  archivePasswordWeakness = null,
  bindFieldRef,
  onFieldFocus,
  onFieldSubmit,
}: StepProps & PasswordTestProps) {
  const { t } = useTranslation();
  const archivePasswordId = useId();
  const passwordId = useId();
  const weaknessId = useId();
  const confirmId = useId();
  const choiceGroup = useId();
  const choiceLabelId = useId();
  const passwordSettings = useOptionalPasswordSettings();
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
    },
  });
  const intro = createVaultPasswordIntro(draft);
  const importNote = importNoteLine(draft);
  const setsVaultPassword = createVaultSetsPassword(draft);
  const needsArchivePassword = createVaultImportNeedsArchivePassword(draft);
  const archivePasswordWeak = archivePasswordWeakness !== null;
  const ownPasswordMissing = validateCreateVaultStep("password", draft, []).some(
    (code) => code === "password_empty" || code === "password_mismatch",
  );
  const bindPassword = bindFieldRef?.("password");

  const chooseOwnPassword = () => {
    if (draft.vaultPasswordChoice !== "own") onChange({ vaultPasswordChoice: "own" });
  };

  /** The new vault's own password and its confirmation. */
  const vaultPasswordFields = (
    <SettingsFormGrid>
      <SettingsField
        label={t("vault.create.password")}
        htmlFor={passwordId}
        labelAction={
          passwordGen.available ? (
            <GeneratePasswordButton busy={passwordGen.busy} onClick={passwordGen.generate} />
          ) : undefined
        }
      >
        <PasswordInput
          id={passwordId}
          ref={bindPassword}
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
          onChange={(e) => {
            passwordGen.clearFailed();
            onChange({ password: e.target.value });
          }}
        />
        {passwordGen.failed ? (
          <p role="alert" className="text-xs text-on-error-container">
            {t("action.generate_password_failed")}
          </p>
        ) : null}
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
          confirmation
          autoComplete="new-password"
          onFocus={() => onFieldFocus?.("passwordConfirm")}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              onFieldSubmit?.("passwordConfirm");
            }
          }}
          onChange={(e) => onChange({ passwordConfirm: e.target.value })}
        />
        <FieldErrors errors={createVaultErrorsForField(errors, "passwordConfirm")} />
      </SettingsField>
    </SettingsFormGrid>
  );

  return (
    <SettingsFormGrid>
      <p className="text-sm text-on-surface-variant">{t(intro.key, intro.params)}</p>
      <p className="text-sm font-medium text-on-error-container">{t("warning.password_loss")}</p>
      {needsArchivePassword ? (
        <>
          <SettingsField label={t("vault.create.archive_password")} htmlFor={archivePasswordId}>
            <PasswordInput
              id={archivePasswordId}
              ref={bindFieldRef?.("archivePassword")}
              value={draft.archivePassword}
              autoComplete="current-password"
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
            />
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
                disabled={!draft.archivePassword}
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
          {importNote ? <ImportLineText line={importNote} /> : null}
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
                badge={archivePasswordWeak ? ["default", "insecure"] : "default"}
                tone={archivePasswordWeak ? "insecure" : "default"}
                onSelect={() => onChange({ vaultPasswordChoice: "archive" })}
                footer={
                  archivePasswordWeak ? (
                    <PasswordWeaknessNotice weakness={archivePasswordWeakness} />
                  ) : undefined
                }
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
    </SettingsFormGrid>
  );
}

/** Every setting of a vault, each section closed on its default. */
function CreateVaultSettingsStep(form: StepProps) {
  const {
    draft,
    errors,
    problemRef,
    onChange,
    groups = NO_VAULT_GROUPS,
    groupsUnavailable = false,
    includeHidden = false,
    here = null,
    appBackups,
    appUnlocked,
  } = form;
  const { t } = useTranslation();
  const makesNewStore = createVaultMakesNewStore(draft);
  const visibility = createVaultVisibility(draft, groups);
  const firstProblem = createVaultFirstSectionWith(errors);

  return (
    <div className="space-y-1.5 sm:space-y-2">
      <p className="text-sm text-on-surface-variant">{t("vault.create.settings_intro")}</p>
      <SettingsLockedNotice draft={draft} />

      <CreateVaultSection id="kdf" form={form}>
        <SettingsLockedFields draft={draft}>
          <VaultSettingsKdfSection
            value={draft.kdf}
            choosesEffort={makesNewStore}
            archiveKdf={draft.archiveKdf}
            onChange={(kdf) => onChange({ kdf })}
          />
        </SettingsLockedFields>
      </CreateVaultSection>

      <CreateVaultSection id="backup" form={form}>
        {importKeepBackupsApplies(draft) && draft.importKeepBackups ? (
          <p className="text-sm text-on-surface-variant" role="status">
            {t(
              draft.importBackupCount === 1
                ? "vault.create.backup_destination_one"
                : "vault.create.backup_destination",
              { count: draft.importBackupCount },
            )}
          </p>
        ) : null}
        <SettingsLockedFields draft={draft}>
          {appBackups ? (
            <VaultSettingsBackupSection
              settings={draft.backup}
              saved={NOTHING_SAVED}
              here={here}
              vaultId={null}
              appBackups={appBackups}
              onChange={(patch) => onChange({ backup: { ...draft.backup, ...patch } })}
            />
          ) : null}
        </SettingsLockedFields>
        <FieldErrors
          errors={createVaultErrorsForField(errors, "backupFolder")}
          boxRef={firstProblem === "backup" ? problemRef : undefined}
        />
      </CreateVaultSection>

      <CreateVaultSection id="storage" form={form}>
        <SettingsLockedFields draft={draft}>
          <VaultSettingsStorageSection
            settings={draft.storage}
            disabled={!makesNewStore}
            disabledLine={importsVaultCopy(draft) ? t("vault.create.storage_copied") : null}
            onChange={(patch) => onChange({ storage: { ...draft.storage, ...patch } })}
          />
        </SettingsLockedFields>
      </CreateVaultSection>

      <CreateVaultSection id="unlocked_folder" form={form}>
        <SettingsLockedFields draft={draft}>
          {appUnlocked && form.driver ? (
            <VaultSettingsUnlockedFolderSection
              driver={form.driver}
              settings={draft.unlocked_folder}
              saved={{ ...draft.unlocked_folder, devices: NOTHING_SAVED }}
              here={here}
              vaultId={null}
              appUnlocked={appUnlocked}
              plaintext={draft.storage.mode === "plain_text"}
              showUnchosen={false}
              onChange={(patch) =>
                onChange({ unlocked_folder: { ...draft.unlocked_folder, ...patch } })
              }
            />
          ) : null}
        </SettingsLockedFields>
        <FieldErrors
          errors={createVaultErrorsForField(errors, "unlockedFolder")}
          boxRef={firstProblem === "unlocked_folder" ? problemRef : undefined}
        />
      </CreateVaultSection>

      <CreateVaultSection id="auto_close" form={form}>
        <SettingsLockedFields draft={draft}>
          <VaultSettingsCloseSection
            autoClose={draft.auto_close}
            onAutoCloseChange={(patch) =>
              onChange({ auto_close: { ...draft.auto_close, ...patch } })
            }
          />
        </SettingsLockedFields>
      </CreateVaultSection>

      <CreateVaultSection id="clipboard" form={form}>
        <SettingsLockedFields draft={draft}>
          <VaultSettingsClipboardSection
            clipboard={draft.clipboard}
            onClipboardChange={(patch) => onChange({ clipboard: { ...draft.clipboard, ...patch } })}
          />
        </SettingsLockedFields>
      </CreateVaultSection>

      <CreateVaultSection id="list" form={form}>
        <SettingsFormGrid>
          <div ref={firstProblem === "list" ? problemRef : undefined} className="scroll-mb-6">
            <SettingsFormGrid>
              <p className="text-xs leading-relaxed text-on-surface-variant">
                {t("vault.create.group_intro")}
              </p>
              <VaultSettingsGroupSection
                groups={groups}
                includeHidden={includeHidden}
                disabled={groupsUnavailable}
                selectedGroupId={draft.groupMode === "existing" ? draft.groupId : ""}
                newGroupName={draft.groupName}
                newNameHint={t("vault.create.group_create_help")}
                onSelectedGroupIdChange={(nextId) => {
                  if (!nextId) {
                    onChange({ groupMode: "none", groupId: "", groupName: "" });
                    return;
                  }
                  onChange({
                    groupMode: "existing",
                    groupId: nextId,
                    groupName: "",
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
            </SettingsFormGrid>
          </div>
          <SettingsLockedFields draft={draft}>
            <VaultListFields
              settings={{ order: draft.order, hidden: visibility.hidden }}
              onChange={onChange}
              hiddenLockedHint={
                visibility.byGroup
                  ? t(
                      visibility.byGroup === "hidden"
                        ? "vault.create.group_hides_vault"
                        : "vault.create.group_shows_vault",
                    )
                  : null
              }
            />
          </SettingsLockedFields>
        </SettingsFormGrid>
      </CreateVaultSection>

      <CreateVaultSection id="file_manager" form={form}>
        <SettingsLockedFields draft={draft}>
          <VaultFileManagerFields
            fileManager={draft.file_manager}
            onFileManagerChange={(patch) =>
              onChange({ file_manager: { ...draft.file_manager, ...patch } })
            }
          />
        </SettingsLockedFields>
      </CreateVaultSection>

      <CreateVaultSection id="overwriting" form={form}>
        <SettingsLockedFields draft={draft}>
          <VaultSettingsOverwritingSection
            settings={draft.security}
            plaintext={draft.storage.mode === "plain_text"}
            onChange={(patch) => onChange({ security: { ...draft.security, ...patch } })}
          />
        </SettingsLockedFields>
      </CreateVaultSection>
    </div>
  );
}
