import { BackupScopeOptions } from "@/components/BackupScopeOptions";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import {
  Button,
  FooterFailure,
  FooterNotice,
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
  VaultSettingsSection,
  VaultSettingsSevenZipSection,
} from "@/components/settings";
import { ExportFolderField } from "@/components/ExportFolderField";
import { useTranslation } from "@/i18n";
import { createVaultErrorI18nKey } from "@/lib/errorMessages";
import { onEnterPress } from "@/lib/enterPress";
import { useVaultService } from "@/platform/services";
import { useErrorToast } from "@/hooks/useErrorToast";
import {
  DEFAULT_SEVEN_ZIP,
  DEFAULT_SEVEN_ZIP_PASSWORD_FIELDS,
  DEFAULT_VAULT_EXPORT_FORMAT,
  DEFAULT_VAULT_EXPORT_INCLUDE,
  VAULT_EXPORT_PROGRESS_COPY,
  exportFilenameSanitizeKind,
  sevenZipNewPasswordPending,
  sevenZipProtection,
  vaultExportFilename,
  vaultExportOptionsSummaryKey,
  vaultExportPending,
  vaultExportRiskKey,
  vaultPublicText,
  type VaultExportFormat,
  type VaultExportInclude,
  type VaultExportPasswordFormat,
  type VaultExportRequest,
  type VaultExportRun,
  type VaultListItem,
  type VaultSettingsConfig,
  type WindowFailure,
} from "@upriv/shared";
import { usePasswordWeakness, useSecondPress } from "@upriv/shared/react";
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
  /** It repeats the password typed above it. */
  confirmation?: boolean;
  hint?: string;
  value: string;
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
  confirmation,
  hint,
  value,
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
        autoComplete={autoComplete}
        confirmation={confirmation}
        disabled={disabled}
        aria-describedby={describedBy}
        aria-invalid={error ? true : undefined}
        aria-errormessage={error ? `${id}-error` : undefined}
        onKeyDown={onEnterPress(onEnter)}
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

interface ExportMoreOptionsProps {
  summary: string | null;
  /** Something inside must stay in sight, so the section stays open. */
  held?: boolean;
  children: ReactNode;
}

/** What an export option can leave as it is, closed until the person opens it. */
function ExportMoreOptions({ summary, held = false, children }: ExportMoreOptionsProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  return (
    <VaultSettingsSection
      nested
      title={t("app.menu.more")}
      summary={summary === null ? null : { text: summary, tone: "neutral" }}
      open={open || held}
      onOpenChange={setOpen}
    >
      <div className="space-y-3">{children}</div>
    </VaultSettingsSection>
  );
}

interface ExportIncludeSwitchesProps {
  include: VaultExportInclude;
  disabled: boolean;
  onChange: (include: VaultExportInclude) => void;
}

/** What `.upriv-meta/` carries beside the vault folder. */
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
    </div>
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
  /** Why the last export failed. */
  failure: WindowFailure;
  /** What was refused changed, so the reason no longer applies. */
  onClearFailure: () => void;
  /** Each format's folder, kept by the vault list for the next export. */
  folders: VaultExportFolders;
  onClose: () => void;
  /** Export into `destDir`, the chosen format's folder. */
  onConfirm: (request: VaultExportRequest, destDir: string) => void;
  /** Ask the running export to stop (`job_stop`); core removes its unfinished file. */
  onStop: () => void;
}

export function ExportVaultModal({
  vault,
  open,
  running = null,
  failure,
  onClearFailure,
  folders,
  onClose,
  onConfirm,
  onStop,
}: ExportVaultModalProps) {
  const { t } = useTranslation();
  const { toast, dismiss, showError } = useErrorToast();
  const vaultService = useVaultService();
  const formatGroup = useId();
  const archiveChoiceGroup = useId();
  const archiveChoiceLabelId = useId();
  const archiveNoneLabelId = useId();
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
  const [includes, setIncludes] = useState(DEFAULT_INCLUDES);
  const [backupsBlocked, setBackupsBlocked] = useState(false);
  const [storeBackups, setStoreBackups] = useState<VaultExportInclude["backups"]>("none");
  const [sevenZipAvailable, setSevenZipAvailable] = useState(false);
  const exporting = running !== null;
  const exportingRef = useRef(exporting);
  exportingRef.current = exporting;
  const { cancelPick: cancelZipPick } = folders.store_zip;
  const { cancelPick: cancelSevenZipPick } = folders.seven_zip;
  const { cancelPick: cancelPlainPick } = folders.plain_zip;
  const vaultId = vault?.id ?? null;
  const { passwordError, reason } = failure;
  const vaultText = useMemo(
    () => vaultPublicText({ displayName: vault?.displayName ?? "" }),
    [vault?.displayName],
  );
  /** The vault's password as the `.7z`'s: what its Same as the vault's option warns about. */
  const sameWeakness = usePasswordWeakness(passwords.seven_zip, vaultText);
  const samePasswordWeak = sameWeakness !== null;
  /**
   * A new password is judged against the vault's as well: a `.7z` password
   * close to it is not a password of its own.
   */
  const archiveWeakness = usePasswordWeakness(
    archiveFields.choice === "own" ? archiveFields.password : "",
    vaultText,
    passwords.seven_zip,
  );
  /** Why this export is insecure: Export says it and asks for a second press. */
  const riskKey = vaultExportRiskKey(
    chosenFormat,
    archiveFields.choice,
    archiveFields.choice === "own" ? archiveWeakness : sameWeakness,
  );
  const secondPress = useSecondPress(riskKey !== null);
  const { disarm } = secondPress;
  const chosenFolderPath = folders[chosenFormat].path;
  const clearReasonRef = useRef(() => {});
  clearReasonRef.current = () => {
    if (reason !== null) onClearFailure();
  };
  const focusRefusedRef = useRef(() => {});
  focusRefusedRef.current = () => {
    if (chosenFormat !== "store_zip") passwordRefs[chosenFormat].current?.focus();
  };
  // A refused password is typed again: its field takes the cursor, which brings
  // it back into view.
  useEffect(() => {
    if (passwordError !== null && !exporting) focusRefusedRef.current();
  }, [exporting, passwordError]);
  // Something the export would run with changed: an armed Export asks again,
  // and the reason the last one failed goes. A refused password stays marked
  // until it is edited itself.
  useEffect(() => {
    disarm();
    clearReasonRef.current();
  }, [
    disarm,
    open,
    vaultId,
    chosenFormat,
    passwords,
    archiveFields,
    sevenZip,
    includes,
    storeBackups,
    chosenFolderPath,
  ]);
  const passwordSettings = useOptionalPasswordSettings();
  const archivePasswordGen = useGeneratePassword({
    length: passwordSettings.generated_seven_zip_length,
    vaultText,
    avoidPassword: passwords.seven_zip,
    onGenerated: (password) => {
      setArchiveFields((current) => ({ ...current, password, confirm: "" }));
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
      cancelArchiveGen();
      setIncludes(DEFAULT_INCLUDES);
      setStoreBackups("none");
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
    setBackupsBlocked(false);
    setPasswords(NO_PASSWORDS);
    setArchiveFields(DEFAULT_SEVEN_ZIP_PASSWORD_FIELDS);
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
  /** The `.7z` has no password: anyone who gets the file reads the vault. */
  const sevenZipUnencrypted =
    running?.format === "seven_zip"
      ? running.archiveUnencrypted === true
      : archiveFields.choice === "none";
  const folder = folders[format];
  const formatReady =
    format === "store_zip"
      ? zipPending === null
      : (format !== "seven_zip" || sevenZipAvailable) &&
        passwordPending(format) === null &&
        passwordError === null;
  const ready =
    !exporting && !folder.picking && formatReady && (format !== "store_zip" || !backupsBlocked);

  const confirm = () => {
    if (!ready) return;
    secondPress.press(() =>
      onConfirm(
        {
          format,
          sevenZip,
          password: format === "store_zip" ? undefined : passwords[format],
          ...(format === "seven_zip" ? sevenZipProtection(passwords.seven_zip, archiveFields) : {}),
          include:
            format === "store_zip"
              ? {
                  ...DEFAULT_VAULT_EXPORT_INCLUDE,
                  backups: storeBackups,
                }
              : includes[format],
        },
        folder.path.trim(),
      ),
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
    if (pending !== null) {
      folders[option].fieldRef.current?.focus();
      return;
    }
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
    const missing = passwordPending("seven_zip");
    if (missing === "password" || passwordError !== null) {
      sevenZipPasswordRef.current?.focus();
      return;
    }
    if (missing !== null) {
      folders.seven_zip.fieldRef.current?.focus();
      return;
    }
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
    if (option !== chosenFormat) onClearFailure();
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
        onClearFailure();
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
        confirmation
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

  const moreSummary = (option: VaultExportFormat) => {
    const key = vaultExportOptionsSummaryKey(
      option,
      storeBackups,
      archiveFields.choice,
      sevenZip.encrypt_file_names,
    );
    return key === null ? null : t(key);
  };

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
      panelClassName="max-w-3xl"
      footer={
        <div className="relative flex flex-wrap justify-end gap-2">
          <div aria-live="polite">
            {secondPress.armed && riskKey ? <FooterNotice>{t(riskKey)}</FooterNotice> : null}
          </div>
          {reason ? <FooterFailure>{reason}</FooterFailure> : null}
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
            <Button
              // As an armed Stop: red, and it says what the next press does.
              variant={secondPress.armed ? "danger" : "primary"}
              size="sm"
              disabled={!ready}
              onClick={confirm}
            >
              {t(
                secondPress.armed
                  ? "vault.export.dialog.confirm_again"
                  : "vault.export.dialog.confirm",
              )}
            </Button>
          )}
        </div>
      }
    >
      <div className="space-y-4" onPointerDown={disarm}>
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
                  <ExportMoreOptions summary={moreSummary("store_zip")} held={backupsBlocked}>
                    <p className="text-xs leading-relaxed text-on-surface-variant">
                      {t("vault.export.dialog.zip_no_compression")}
                    </p>
                    <BackupScopeOptions
                      onBlocked={setBackupsBlocked}
                      target={vaultId}
                      scope={storeBackups}
                      disabled={exporting}
                      onChange={setStoreBackups}
                    />
                  </ExportMoreOptions>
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
            badge={sevenZipUnencrypted ? "insecure" : undefined}
            tone={sevenZipUnencrypted ? "insecure" : "default"}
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
                        badge={samePasswordWeak ? ["default", "insecure"] : "default"}
                        tone={samePasswordWeak ? "insecure" : "default"}
                        disabled={exporting}
                        onSelect={() =>
                          setArchiveFields((current) => ({ ...current, choice: "vault" }))
                        }
                        footer={
                          samePasswordWeak ? (
                            <PasswordWeaknessNotice weakness={sameWeakness} />
                          ) : undefined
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
                  <ExportMoreOptions
                    summary={moreSummary("seven_zip")}
                    held={archiveFields.choice === "none"}
                  >
                    <VaultSettingsSevenZipSection
                      config={sevenZip}
                      disabled={exporting}
                      unencrypted={sevenZipUnencrypted}
                      onChange={(patch) => setSevenZip((current) => ({ ...current, ...patch }))}
                    />
                    {includeSwitches("seven_zip")}
                    {/* Out of the way of the other two passwords, and in sight while chosen. */}
                    <div className="min-w-0 space-y-1.5">
                      <p id={archiveNoneLabelId} className="text-sm font-medium text-on-surface">
                        {t("vault.export.dialog.seven_zip_archive_password")}
                      </p>
                      <div role="radiogroup" aria-labelledby={archiveNoneLabelId}>
                        <PolicyRadioOption
                          groupName={archiveChoiceGroup}
                          value="none"
                          checked={archiveFields.choice === "none"}
                          title={t("vault.export.dialog.seven_zip_archive_none")}
                          description={t("vault.export.dialog.seven_zip_archive_none_desc")}
                          badge="insecure"
                          tone="insecure"
                          disabled={exporting}
                          onSelect={() =>
                            setArchiveFields((current) => ({ ...current, choice: "none" }))
                          }
                        />
                      </div>
                    </div>
                  </ExportMoreOptions>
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
                  <ExportMoreOptions summary={moreSummary("plain_zip")}>
                    {includeSwitches("plain_zip")}
                  </ExportMoreOptions>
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
