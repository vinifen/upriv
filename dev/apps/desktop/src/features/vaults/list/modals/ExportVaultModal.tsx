import { useEffect, useId, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import {
  Button,
  GeneratePasswordButton,
  JobProgressBar,
  JobStopButton,
  Modal,
  PasswordInput,
  PasswordWeaknessNotice,
  SwitchRow,
  Toast,
} from "@/components/ui";
import { useOptionalPasswordSettings } from "@/features/system/settings";
import { useGeneratePassword } from "@/hooks/useGeneratePassword";
import {
  PolicyRadioOption,
  SettingsField,
  VaultSettingsSevenZipSection,
} from "@/components/settings";
import { ExportFolderField } from "@/components/ExportFolderField";
import { useTranslation } from "@/i18n";
import { createVaultErrorI18nKey } from "@/lib/errorMessages";
import { useVaultService } from "@/platform/services";
import { useErrorToast } from "@/hooks/useErrorToast";
import {
  DEFAULT_SEVEN_ZIP,
  DEFAULT_SEVEN_ZIP_PASSWORD_FIELDS,
  DEFAULT_VAULT_EXPORT_FORMAT,
  DEFAULT_VAULT_EXPORT_INCLUDE,
  VAULT_EXPORT_PROGRESS_COPY,
  exportFilenameSanitizeKind,
  sevenZipArchivePassword,
  sevenZipNewPasswordPending,
  vaultExportFilename,
  vaultExportPending,
  vaultPublicText,
  type VaultExportFormat,
  type VaultExportInclude,
  type VaultExportPasswordFormat,
  type VaultExportRequest,
  type VaultExportRun,
  type VaultListItem,
  type VaultSettingsConfig,
} from "@upriv/shared";
import { usePasswordWeakness } from "@upriv/shared/react";
import type { VaultExportFolders } from "../hooks/useVaultExportFolders";

const NO_PASSWORDS: Record<VaultExportPasswordFormat, string> = { seven_zip: "", plain_zip: "" };

const DEFAULT_INCLUDES: Record<VaultExportPasswordFormat, VaultExportInclude> = {
  seven_zip: DEFAULT_VAULT_EXPORT_INCLUDE,
  plain_zip: DEFAULT_VAULT_EXPORT_INCLUDE,
};

interface ExportPasswordFieldProps {
  inputRef: RefObject<HTMLInputElement>;
  label?: string;
  labelAction?: ReactNode;
  autoComplete?: "current-password" | "new-password";
  hint?: string;
  value: string;
  revealSignal?: number;
  error: string | null;
  disabled: boolean;
  /** The line under the input that it points at (`aria-describedby`). */
  describedBy?: string;
  /** A line under the input, such as the weakness notice. */
  children?: ReactNode;
  onChange: (value: string) => void;
  onEnter: () => void;
}

/** A password input inside a vault export option. */
function ExportPasswordField({
  inputRef,
  label,
  labelAction,
  autoComplete = "current-password",
  hint,
  value,
  revealSignal,
  error,
  disabled,
  describedBy,
  children,
  onChange,
  onEnter,
}: ExportPasswordFieldProps) {
  const { t } = useTranslation();
  const id = useId();
  return (
    <SettingsField
      label={label ?? t("vault.export.dialog.vault_password")}
      labelAction={labelAction}
      hint={hint}
      htmlFor={id}
    >
      <PasswordInput
        ref={inputRef}
        id={id}
        value={value}
        revealSignal={revealSignal}
        autoComplete={autoComplete}
        disabled={disabled}
        aria-describedby={describedBy}
        aria-invalid={error ? true : undefined}
        aria-errormessage={error ? `${id}-error` : undefined}
        onKeyDown={(event) => {
          if (event.key !== "Enter") return;
          event.preventDefault();
          onEnter();
        }}
        onChange={(event) => onChange(event.target.value)}
      />
      {children}
      {error ? (
        <p id={`${id}-error`} role="alert" className="text-xs text-on-error-container">
          {error}
        </p>
      ) : null}
    </SettingsField>
  );
}

interface ExportIncludeSwitchesProps {
  include: VaultExportInclude;
  disabled: boolean;
  onChange: (include: VaultExportInclude) => void;
}

/**
 * What `.upriv-meta/` carries beside the vault folder. The folder lists live in
 * the settings file, so their switch waits for the settings one.
 */
function ExportIncludeSwitches({ include, disabled, onChange }: ExportIncludeSwitchesProps) {
  const { t } = useTranslation();
  return (
    <div className="space-y-2">
      <SwitchRow
        checked={include.workspace}
        disabled={disabled}
        label={t("vault.export.dialog.include_workspace")}
        hint={t("vault.export.dialog.include_workspace_hint")}
        onChange={(workspace) => onChange({ ...include, workspace })}
      />
      <SwitchRow
        checked={include.settings}
        disabled={disabled}
        label={t("vault.export.dialog.include_settings")}
        hint={t("vault.export.dialog.include_settings_hint")}
        onChange={(settings) => onChange({ ...include, settings })}
      />
      <ExportFolderListsSwitch
        checked={include.settings && include.folderLists}
        disabled={disabled || !include.settings}
        onChange={(folderLists) => onChange({ ...include, folderLists })}
      />
    </div>
  );
}

interface ExportFolderListsSwitchProps {
  checked: boolean;
  disabled: boolean;
  onChange: (folderLists: boolean) => void;
}

/** Keep folder lists: the settings carry the vault's unlocked folder and backup lists. */
function ExportFolderListsSwitch({ checked, disabled, onChange }: ExportFolderListsSwitchProps) {
  const { t } = useTranslation();
  return (
    <SwitchRow
      checked={checked}
      disabled={disabled}
      label={t("vault.export.dialog.include_folder_lists")}
      hint={t("vault.export.dialog.include_folder_lists_hint")}
      onChange={onChange}
    />
  );
}

interface ExportBackupsSwitchProps {
  checked: boolean;
  disabled: boolean;
  onChange: (backups: boolean) => void;
}

/** Take the backups along: a store zip carries every backup of the vault. */
function ExportBackupsSwitch({ checked, disabled, onChange }: ExportBackupsSwitchProps) {
  const { t } = useTranslation();
  return (
    <SwitchRow
      checked={checked}
      disabled={disabled}
      label={t("vault.export.dialog.include_backups")}
      hint={t("vault.export.dialog.include_backups_hint")}
      onChange={onChange}
    />
  );
}

interface ExportVaultModalProps {
  vault: VaultListItem | null;
  open: boolean;
  /**
   * This vault's export in flight. The options are locked, and the one being
   * written shows how far it got in place of its fields.
   */
  running?: VaultExportRun | null;
  /** Why the last export refused its password (wrong, or the unlock limit). */
  passwordError?: string | null;
  /** Each format's folder, kept by the vault list for the next export. */
  folders: VaultExportFolders;
  onClose: () => void;
  /** Export into `destDir`, the chosen format's folder. */
  onConfirm: (request: VaultExportRequest, destDir: string) => void;
  /** Ask the running export to stop (`job_stop`); core removes its unfinished file. */
  onStop: () => void;
  /** The password changed, so its refusal no longer applies. */
  onPasswordEdited?: () => void;
}

export function ExportVaultModal({
  vault,
  open,
  running = null,
  passwordError = null,
  folders,
  onClose,
  onConfirm,
  onStop,
  onPasswordEdited,
}: ExportVaultModalProps) {
  const { t } = useTranslation();
  const { toast, dismiss, showError } = useErrorToast();
  const vaultService = useVaultService();
  const formatGroup = useId();
  const archiveChoiceGroup = useId();
  const archiveChoiceLabelId = useId();
  const archiveWeaknessId = useId();
  const sevenZipPasswordRef = useRef<HTMLInputElement>(null);
  const archivePasswordRef = useRef<HTMLInputElement>(null);
  const archiveConfirmRef = useRef<HTMLInputElement>(null);
  const plainPasswordRef = useRef<HTMLInputElement>(null);
  const passwordRefs = { seven_zip: sevenZipPasswordRef, plain_zip: plainPasswordRef };
  const [chosenFormat, setChosenFormat] = useState<VaultExportFormat>(DEFAULT_VAULT_EXPORT_FORMAT);
  const [sevenZip, setSevenZip] = useState<VaultSettingsConfig["seven_zip"]>(DEFAULT_SEVEN_ZIP);
  const [passwords, setPasswords] = useState(NO_PASSWORDS);
  const [archiveFields, setArchiveFields] = useState(DEFAULT_SEVEN_ZIP_PASSWORD_FIELDS);
  const [archiveRevealSignal, setArchiveRevealSignal] = useState(0);
  const [includes, setIncludes] = useState(DEFAULT_INCLUDES);
  const [storeFolderLists, setStoreFolderLists] = useState(false);
  const [storeBackups, setStoreBackups] = useState(false);
  const [sevenZipAvailable, setSevenZipAvailable] = useState(false);
  const exporting = running !== null;
  const exportingRef = useRef(exporting);
  exportingRef.current = exporting;
  const { cancelPick: cancelZipPick } = folders.store_zip;
  const { cancelPick: cancelSevenZipPick } = folders.seven_zip;
  const { cancelPick: cancelPlainPick } = folders.plain_zip;
  const vaultId = vault?.id ?? null;
  const vaultText = useMemo(
    () => vaultPublicText({ displayName: vault?.displayName ?? "" }),
    [vault?.displayName],
  );
  /**
   * Only a new password is judged, and against the vault's as well: a `.7z`
   * password close to it is not a password of its own.
   */
  const archiveWeakness = usePasswordWeakness(
    archiveFields.choice === "own" ? archiveFields.password : "",
    vaultText,
    passwords.seven_zip,
  );
  const passwordSettings = useOptionalPasswordSettings();
  const archivePasswordGen = useGeneratePassword({
    length: passwordSettings.generated_seven_zip_length,
    vaultText,
    avoidPassword: passwords.seven_zip,
    onGenerated: (password) => {
      setArchiveFields((current) => ({ ...current, password, confirm: "" }));
      setArchiveRevealSignal((count) => count + 1);
    },
  });
  const cancelArchiveGen = archivePasswordGen.cancel;

  // Opening the window for a vault starts its choices over, unless it shows that
  // vault's export still running. An export that ends while the window is open
  // keeps them, so a refused password can be corrected in place.
  useEffect(() => {
    if (!open || vaultId === null) return;
    if (!exportingRef.current) {
      setChosenFormat(DEFAULT_VAULT_EXPORT_FORMAT);
      setSevenZip(DEFAULT_SEVEN_ZIP);
      setPasswords(NO_PASSWORDS);
      setArchiveFields(DEFAULT_SEVEN_ZIP_PASSWORD_FIELDS);
      setArchiveRevealSignal(0);
      cancelArchiveGen();
      setIncludes(DEFAULT_INCLUDES);
      setStoreFolderLists(false);
      setStoreBackups(false);
      setSevenZipAvailable(false);
    }
    let cancelled = false;
    void vaultService
      .getSettings(vaultId)
      .then((settings) => {
        if (cancelled || exportingRef.current || !settings?.seven_zip) return;
        setSevenZip(settings.seven_zip);
      })
      .catch((error) => {
        if (cancelled) return;
        showError(error, "error.unexpected");
      });
    void vaultService
      .exportCapabilities()
      .then((caps) => {
        if (cancelled) return;
        setSevenZipAvailable(caps.sevenZip);
        if (!caps.sevenZip && !exportingRef.current) {
          setChosenFormat((current) =>
            current === "seven_zip" ? DEFAULT_VAULT_EXPORT_FORMAT : current,
          );
        }
      })
      .catch(() => {
        if (cancelled) return;
        setSevenZipAvailable(false);
      });
    return () => {
      cancelled = true;
    };
  }, [cancelArchiveGen, open, showError, vaultId, vaultService]);

  // The folders stay for the next export; a pick still open when the window closed is dropped.
  useEffect(() => {
    if (open) return;
    setPasswords(NO_PASSWORDS);
    setArchiveFields(DEFAULT_SEVEN_ZIP_PASSWORD_FIELDS);
    setArchiveRevealSignal(0);
    cancelArchiveGen();
    cancelZipPick();
    cancelSevenZipPick();
    cancelPlainPick();
  }, [cancelArchiveGen, cancelPlainPick, cancelSevenZipPick, cancelZipPick, open]);

  if (!open || !vault) return null;

  // While an export runs, the window shows the format being written.
  const format = running?.format ?? chosenFormat;
  const filenameKind = exportFilenameSanitizeKind(vault.displayName);
  const filename = vaultExportFilename(vault.displayName, format);
  const zipPending = vaultExportPending("store_zip", folders.store_zip.path, "");
  const passwordPending = (option: VaultExportPasswordFormat) =>
    vaultExportPending(option, folders[option].path, passwords[option], archiveFields);
  const archiveMismatch =
    archiveFields.choice === "own" &&
    archiveFields.confirm.length > 0 &&
    archiveFields.confirm !== archiveFields.password;
  const folder = folders[format];
  const formatReady =
    format === "store_zip"
      ? zipPending === null
      : (format !== "seven_zip" || sevenZipAvailable) &&
        passwordPending(format) === null &&
        passwordError === null;
  const ready = !exporting && !folder.picking && formatReady;

  const confirm = () => {
    if (!ready) return;
    onConfirm(
      {
        format,
        sevenZip,
        password: format === "store_zip" ? undefined : passwords[format],
        archivePassword:
          format === "seven_zip"
            ? sevenZipArchivePassword(passwords.seven_zip, archiveFields)
            : undefined,
        include:
          format === "store_zip"
            ? {
                ...DEFAULT_VAULT_EXPORT_INCLUDE,
                folderLists: storeFolderLists,
                backups: storeBackups,
              }
            : includes[format],
      },
      folder.path.trim(),
    );
  };

  /** Enter in the vault password: on to the `.7z`'s new password or the folder while missing, then Export. */
  const passwordEntered = (option: VaultExportPasswordFormat) => {
    const pending = passwordPending(option);
    if (pending === "password" || passwordError !== null) return;
    if (pending === "archive_password" || pending === "archive_confirm") {
      (pending === "archive_password" ? archivePasswordRef : archiveConfirmRef).current?.focus();
      return;
    }
    if (folders[option].chooseIfMissing()) return;
    confirm();
  };

  /**
   * Enter in the `.7z`'s new password or its confirmation: stays while that
   * field's own step is missing, then on to the other one, the vault password,
   * and the folder while missing, then Export.
   */
  const archiveFieldEntered = (field: "archive_password" | "archive_confirm") => {
    const pending = sevenZipNewPasswordPending(archiveFields);
    if (pending === field) return;
    if (pending !== null) {
      (pending === "archive_password" ? archivePasswordRef : archiveConfirmRef).current?.focus();
      return;
    }
    if (passwordPending("seven_zip") === "password" || passwordError !== null) {
      sevenZipPasswordRef.current?.focus();
      return;
    }
    if (folders.seven_zip.chooseIfMissing()) return;
    confirm();
  };

  /** A new password for the `.7z`: its field takes the cursor once it is enabled. */
  const chooseArchiveOwn = () => {
    if (archiveFields.choice !== "own") {
      setArchiveFields((current) => ({ ...current, choice: "own" }));
    }
  };

  const folderHint = (option: VaultExportFormat) =>
    t("vault.export.dialog.package_hint", {
      filename: vaultExportFilename(vault.displayName, option),
      numbered: vaultExportFilename(vault.displayName, option, 2),
    });

  /** A refusal belongs to the option that got it. */
  const chooseFormat = (option: VaultExportFormat) => {
    if (option !== chosenFormat) onPasswordEdited?.();
    setChosenFormat(option);
  };

  const selectSevenZip = () => {
    if (!exporting && sevenZipAvailable) chooseFormat("seven_zip");
  };

  /** The fields both options that decrypt the vault start with. */
  const passwordField = (option: VaultExportPasswordFormat, hint: string) => (
    <ExportPasswordField
      inputRef={passwordRefs[option]}
      hint={hint}
      value={passwords[option]}
      error={format === option ? passwordError : null}
      disabled={exporting}
      onEnter={() => passwordEntered(option)}
      onChange={(value) => {
        setPasswords((current) => ({ ...current, [option]: value }));
        onPasswordEdited?.();
      }}
    />
  );

  /** The `.7z`'s own password and its confirmation, under A new password. */
  const archiveOwnFields = (
    <div className="space-y-3">
      <ExportPasswordField
        inputRef={archivePasswordRef}
        label={t("vault.export.dialog.seven_zip_new_password")}
        labelAction={
          archivePasswordGen.available ? (
            <GeneratePasswordButton
              disabled={exporting}
              busy={archivePasswordGen.busy}
              onClick={archivePasswordGen.generate}
            />
          ) : undefined
        }
        autoComplete="new-password"
        value={archiveFields.password}
        revealSignal={archiveRevealSignal}
        error={null}
        disabled={exporting}
        describedBy={archiveWeaknessId}
        onEnter={() => archiveFieldEntered("archive_password")}
        onChange={(password) => {
          archivePasswordGen.clearFailed();
          setArchiveFields((current) => ({ ...current, password }));
        }}
      >
        {archivePasswordGen.failed ? (
          <p role="alert" className="text-xs text-on-error-container">
            {t("action.generate_password_failed")}
          </p>
        ) : null}
        <PasswordWeaknessNotice id={archiveWeaknessId} weakness={archiveWeakness} />
      </ExportPasswordField>
      <ExportPasswordField
        inputRef={archiveConfirmRef}
        label={t("vault.export.dialog.seven_zip_new_password_confirm")}
        autoComplete="new-password"
        value={archiveFields.confirm}
        error={archiveMismatch ? t(createVaultErrorI18nKey("password_mismatch")) : null}
        disabled={exporting}
        onEnter={() => archiveFieldEntered("archive_confirm")}
        onChange={(confirm) => setArchiveFields((current) => ({ ...current, confirm }))}
      />
    </div>
  );

  const includeSwitches = (option: VaultExportPasswordFormat) => (
    <ExportIncludeSwitches
      include={includes[option]}
      disabled={exporting}
      onChange={(include) => setIncludes((current) => ({ ...current, [option]: include }))}
    />
  );

  /** The option being written: how far it got, and how long it has run. */
  const runningPanel = running ? (
    <div className="space-y-2">
      <JobProgressBar
        progress={running.progress}
        startedAt={running.startedAt}
        label={t("vault.export.dialog.title")}
        copy={VAULT_EXPORT_PROGRESS_COPY}
      />
      <p className="text-xs leading-relaxed text-on-surface-variant">
        {t("vault.export.dialog.background_note")}
      </p>
    </div>
  ) : null;

  return (
    <Modal
      open={open}
      title={t("vault.export.dialog.title")}
      titleIcon="download"
      contextTitle={vault.displayName}
      onClose={onClose}
      panelClassName="max-w-2xl"
      footer={
        <div className="flex flex-wrap justify-end gap-2">
          {running ? (
            <JobStopButton
              size="sm"
              stoppingSince={running.stoppingSince}
              stoppable={running.progress?.stoppable ?? true}
              onStop={onStop}
              label={t("vault.export.dialog.stop")}
              stoppingLabel={t("vault.export.dialog.stopping")}
            />
          ) : (
            <Button variant="primary" size="sm" disabled={!ready} onClick={confirm}>
              {t("vault.export.dialog.confirm")}
            </Button>
          )}
        </div>
      }
    >
      <div className="space-y-4">
        <p className="text-sm leading-relaxed text-on-surface-variant">
          {t("vault.export.dialog.format_help")}
        </p>
        {filenameKind === "adjusted" ? (
          <p className="text-sm leading-relaxed text-on-surface-variant">
            {t("vault.export.filename_sanitized", { filename })}
          </p>
        ) : null}
        {filenameKind === "fallback" ? (
          <p className="text-sm leading-relaxed text-on-error-container">
            {t("vault.export.invalid_filename")}
          </p>
        ) : null}
        <div role="radiogroup" className="grid gap-2">
          <PolicyRadioOption
            groupName={formatGroup}
            value="store_zip"
            checked={format === "store_zip"}
            title={t("vault.export.option.store_zip")}
            description={t("vault.export.option.store_zip_desc")}
            badge="recommended"
            disabled={exporting && format !== "store_zip"}
            attention={zipPending !== null}
            onSelect={() => {
              if (!exporting) chooseFormat("store_zip");
            }}
            footer={
              format === "store_zip" && runningPanel ? (
                runningPanel
              ) : (
                <div className="space-y-3">
                  <ExportFolderField
                    folder={folders.store_zip}
                    hint={folderHint("store_zip")}
                    disabled={exporting}
                  />
                  <p className="text-xs leading-relaxed text-on-surface-variant">
                    {t("vault.export.dialog.zip_no_compression")}
                  </p>
                  <ExportFolderListsSwitch
                    checked={storeFolderLists}
                    disabled={exporting}
                    onChange={setStoreFolderLists}
                  />
                  <ExportBackupsSwitch
                    checked={storeBackups}
                    disabled={exporting}
                    onChange={setStoreBackups}
                  />
                </div>
              )
            }
          />
          <PolicyRadioOption
            groupName={formatGroup}
            value="seven_zip"
            checked={format === "seven_zip"}
            title={t("vault.export.option.seven_zip")}
            description={
              sevenZipAvailable
                ? t("vault.export.option.seven_zip_desc")
                : t("vault.export.dialog.seven_zip_unavailable")
            }
            disabled={exporting ? format !== "seven_zip" : !sevenZipAvailable}
            attention={passwordPending("seven_zip") !== null || passwordError !== null}
            onSelect={selectSevenZip}
            footer={
              format === "seven_zip" && runningPanel ? (
                runningPanel
              ) : (
                <div className="space-y-3">
                  {passwordField("seven_zip", t("vault.export.dialog.seven_zip_password_help"))}
                  <div className="min-w-0 space-y-1.5">
                    <p id={archiveChoiceLabelId} className="text-sm font-medium text-on-surface">
                      {t("vault.export.dialog.seven_zip_archive_password")}
                    </p>
                    <div
                      role="radiogroup"
                      aria-labelledby={archiveChoiceLabelId}
                      className="grid gap-2"
                    >
                      <PolicyRadioOption
                        groupName={archiveChoiceGroup}
                        value="vault"
                        checked={archiveFields.choice === "vault"}
                        title={t("vault.export.dialog.seven_zip_archive_same")}
                        description={t("vault.export.dialog.seven_zip_archive_same_desc")}
                        badge="default"
                        disabled={exporting}
                        onSelect={() =>
                          setArchiveFields((current) => ({ ...current, choice: "vault" }))
                        }
                      />
                      <PolicyRadioOption
                        groupName={archiveChoiceGroup}
                        value="own"
                        checked={archiveFields.choice === "own"}
                        title={t("vault.export.dialog.seven_zip_archive_own")}
                        description={t("vault.export.dialog.seven_zip_archive_own_desc")}
                        disabled={exporting}
                        attention={sevenZipNewPasswordPending(archiveFields) !== null}
                        onSelect={chooseArchiveOwn}
                        footer={archiveOwnFields}
                      />
                    </div>
                  </div>
                  <ExportFolderField
                    folder={folders.seven_zip}
                    hint={folderHint("seven_zip")}
                    disabled={exporting}
                  />
                  <VaultSettingsSevenZipSection
                    config={sevenZip}
                    disabled={exporting}
                    onChange={(patch) => setSevenZip((current) => ({ ...current, ...patch }))}
                  />
                  {includeSwitches("seven_zip")}
                </div>
              )
            }
          />
          <PolicyRadioOption
            groupName={formatGroup}
            value="plain_zip"
            checked={format === "plain_zip"}
            title={t("vault.export.option.plain_zip")}
            description={t("vault.export.option.plain_zip_desc")}
            badge="insecure"
            tone="insecure"
            disabled={exporting && format !== "plain_zip"}
            attention={passwordPending("plain_zip") !== null || passwordError !== null}
            onSelect={() => {
              if (!exporting) chooseFormat("plain_zip");
            }}
            footer={
              format === "plain_zip" && runningPanel ? (
                runningPanel
              ) : (
                <div className="space-y-3">
                  {passwordField("plain_zip", t("vault.export.dialog.plain_zip_password_help"))}
                  <ExportFolderField
                    folder={folders.plain_zip}
                    hint={folderHint("plain_zip")}
                    disabled={exporting}
                  />
                  {includeSwitches("plain_zip")}
                </div>
              )
            }
          />
        </div>
      </div>
      {/* A portal: it shows above this window. */}
      <Toast toast={toast} onDismiss={dismiss} />
    </Modal>
  );
}
