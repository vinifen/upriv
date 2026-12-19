import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { Platform, StyleSheet, Text, TextInput, View } from "react-native";
import {
  DEFAULT_SEVEN_ZIP,
  DEFAULT_SEVEN_ZIP_PASSWORD_FIELDS,
  DEFAULT_VAULT_EXPORT_FORMAT,
  DEFAULT_VAULT_EXPORT_INCLUDE,
  VAULT_EXPORT_PROGRESS_COPY,
  createVaultErrorI18nKey,
  exportFilenameSanitizeKind,
  plainZipDestinationAvailable,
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
import { useTranslation } from "@/i18n";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";
import {
  FieldHint,
  FieldLabel,
  FieldLabelRow,
  GeneratePasswordButton,
  PasswordInput,
  PolicyRadioOption,
  SwitchRow,
  VaultSettingsSevenZipSection,
} from "@/components/settings";
import { RadioGroup, Warning } from "@/components/settings/settingsFields";
import { useOptionalPasswordSettings } from "@/features/system/settings";
import { useGeneratePassword } from "@/hooks/useGeneratePassword";
import { ExportFolderField } from "@/components/ExportFolderField";
import {
  Button,
  JobProgressBar,
  JobStopButton,
  Modal,
  ModalFooterActions,
  PasswordWeaknessNotice,
} from "@/components/ui";
import { useVaultService } from "@/platform/services";
import type { VaultExportFolders } from "./hooks/useVaultExportFolders";

const NO_PASSWORDS: Record<VaultExportPasswordFormat, string> = { seven_zip: "", plain_zip: "" };

const DEFAULT_INCLUDES: Record<VaultExportPasswordFormat, VaultExportInclude> = {
  seven_zip: DEFAULT_VAULT_EXPORT_INCLUDE,
  plain_zip: DEFAULT_VAULT_EXPORT_INCLUDE,
};

interface ExportPasswordFieldProps {
  inputRef: RefObject<TextInput>;
  label?: string;
  labelAction?: ReactNode;
  autoComplete?: "password" | "password-new";
  hint?: string;
  value: string;
  revealSignal?: number;
  error: string | null;
  editable: boolean;
  submitsExport: boolean;
  /** A line under the field, such as the weakness notice. */
  children?: ReactNode;
  onChange: (value: string) => void;
  onEnter: () => void;
}

/** A password field inside a vault export option. */
function ExportPasswordField({
  inputRef,
  label,
  labelAction,
  autoComplete = "password",
  hint,
  value,
  revealSignal,
  error,
  editable,
  submitsExport,
  children,
  onChange,
  onEnter,
}: ExportPasswordFieldProps) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  const fieldLabel = label ?? t("vault.export.dialog.vault_password");
  return (
    <View style={styles.passwordBlock}>
      {labelAction ? (
        <FieldLabelRow label={fieldLabel} action={labelAction} />
      ) : (
        <FieldLabel>{fieldLabel}</FieldLabel>
      )}
      {hint ? <FieldHint>{hint}</FieldHint> : null}
      <PasswordInput
        ref={inputRef}
        value={value}
        revealSignal={revealSignal}
        editable={editable}
        invalid={error !== null}
        autoComplete={autoComplete}
        autoCapitalize="none"
        autoCorrect={false}
        returnKeyType={submitsExport ? "go" : "next"}
        onSubmitEditing={onEnter}
        onChangeText={onChange}
      />
      {children}
      {error ? (
        <Text
          accessibilityRole="alert"
          style={[typography.caption, { color: colors.onErrorContainer }]}
        >
          {error}
        </Text>
      ) : null}
    </View>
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
    <View style={styles.footer}>
      <SwitchRow
        label={t("vault.export.dialog.include_workspace")}
        hint={t("vault.export.dialog.include_workspace_hint")}
        value={include.workspace}
        disabled={disabled}
        onValueChange={(workspace) => onChange({ ...include, workspace })}
      />
      <SwitchRow
        label={t("vault.export.dialog.include_settings")}
        hint={t("vault.export.dialog.include_settings_hint")}
        value={include.settings}
        disabled={disabled}
        onValueChange={(settings) => onChange({ ...include, settings })}
      />
      <ExportFolderListsSwitch
        value={include.settings && include.folderLists}
        disabled={disabled || !include.settings}
        onValueChange={(folderLists) => onChange({ ...include, folderLists })}
      />
    </View>
  );
}

interface ExportFolderListsSwitchProps {
  value: boolean;
  disabled: boolean;
  onValueChange: (folderLists: boolean) => void;
}

/** Keep folder lists: the settings carry the vault's unlocked folder and backup lists. */
function ExportFolderListsSwitch({ value, disabled, onValueChange }: ExportFolderListsSwitchProps) {
  const { t } = useTranslation();
  return (
    <SwitchRow
      label={t("vault.export.dialog.include_folder_lists")}
      hint={t("vault.export.dialog.include_folder_lists_hint")}
      value={value}
      disabled={disabled}
      onValueChange={onValueChange}
    />
  );
}

interface ExportBackupsSwitchProps {
  value: boolean;
  disabled: boolean;
  onValueChange: (backups: boolean) => void;
}

/** Take the backups along: a store zip carries every backup of the vault. */
function ExportBackupsSwitch({ value, disabled, onValueChange }: ExportBackupsSwitchProps) {
  const { t } = useTranslation();
  return (
    <SwitchRow
      label={t("vault.export.dialog.include_backups")}
      hint={t("vault.export.dialog.include_backups_hint")}
      value={value}
      disabled={disabled}
      onValueChange={onValueChange}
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
  onSettingsLoadError?: (error: unknown) => void;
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
  onSettingsLoadError,
}: ExportVaultModalProps) {
  const { t } = useTranslation();
  const vaultService = useVaultService();
  const { colors, typography } = useTheme();
  const [chosenFormat, setChosenFormat] = useState<VaultExportFormat>(DEFAULT_VAULT_EXPORT_FORMAT);
  const [sevenZip, setSevenZip] = useState<VaultSettingsConfig["seven_zip"]>(DEFAULT_SEVEN_ZIP);
  const [passwords, setPasswords] = useState(NO_PASSWORDS);
  const [archiveFields, setArchiveFields] = useState(DEFAULT_SEVEN_ZIP_PASSWORD_FIELDS);
  const [includes, setIncludes] = useState(DEFAULT_INCLUDES);
  const [storeFolderLists, setStoreFolderLists] = useState(false);
  const [storeBackups, setStoreBackups] = useState(false);
  const sevenZipPasswordRef = useRef<TextInput>(null);
  const archivePasswordRef = useRef<TextInput>(null);
  const archiveConfirmRef = useRef<TextInput>(null);
  const plainPasswordRef = useRef<TextInput>(null);
  const passwordRefs = { seven_zip: sevenZipPasswordRef, plain_zip: plainPasswordRef };
  const [sevenZipAvailable, setSevenZipAvailable] = useState(false);
  const [archiveRevealSignal, setArchiveRevealSignal] = useState(0);
  const exporting = running !== null;
  const exportingRef = useRef(exporting);
  exportingRef.current = exporting;
  // Read through a ref: the list passes a new function on every render, and
  // the window must not start over when the list re-renders (a folder pick).
  const onSettingsLoadErrorRef = useRef(onSettingsLoadError);
  onSettingsLoadErrorRef.current = onSettingsLoadError;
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
        onSettingsLoadErrorRef.current?.(error);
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
  }, [cancelArchiveGen, open, vaultId, vaultService]);

  // The folders stay for the next export; a pick still open when the window closed is let go.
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
  const plainAvailable = plainZipDestinationAvailable(
    folders.plain_zip.path,
    Platform.OS === "android",
  );
  const formatReady =
    format === "store_zip"
      ? zipPending === null
      : (format === "seven_zip" ? sevenZipAvailable : plainAvailable) &&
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

  /** Return in the vault password: on to the `.7z`'s new password or the folder picker, then Export. */
  const passwordEntered = (option: VaultExportPasswordFormat) => {
    const pending = passwordPending(option);
    if (pending === "password" || passwordError !== null) return;
    if (pending === "archive_password" || pending === "archive_confirm") {
      (pending === "archive_password" ? archivePasswordRef : archiveConfirmRef).current?.focus();
      return;
    }
    if (folders[option].chooseIfMissing()) {
      passwordRefs[option].current?.blur();
      return;
    }
    confirm();
  };

  /**
   * Return in the `.7z`'s new password or its confirmation: stays while that
   * field's own step is missing, then on to the other one, the vault password,
   * and the folder picker while missing, then Export.
   */
  const archiveFieldEntered = (field: "archive_password" | "archive_confirm") => {
    const fieldRef = field === "archive_password" ? archivePasswordRef : archiveConfirmRef;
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
    if (folders.seven_zip.chooseIfMissing()) {
      fieldRef.current?.blur();
      return;
    }
    confirm();
  };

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

  /** The field both options that decrypt the vault start with. */
  const passwordField = (option: VaultExportPasswordFormat, hint: string) => (
    <ExportPasswordField
      inputRef={passwordRefs[option]}
      hint={hint}
      value={passwords[option]}
      error={format === option ? passwordError : null}
      editable={!exporting}
      submitsExport={ready}
      onEnter={() => passwordEntered(option)}
      onChange={(value) => {
        setPasswords((current) => ({ ...current, [option]: value }));
        onPasswordEdited?.();
      }}
    />
  );

  /** The `.7z`'s own password and its confirmation, under A new password. */
  const archiveOwnFields = (
    <View style={styles.footer}>
      <ExportPasswordField
        inputRef={archivePasswordRef}
        label={t("vault.export.dialog.seven_zip_new_password")}
        labelAction={
          archivePasswordGen.available ? (
            <GeneratePasswordButton
              disabled={exporting}
              busy={archivePasswordGen.busy}
              onPress={archivePasswordGen.generate}
            />
          ) : undefined
        }
        autoComplete="password-new"
        value={archiveFields.password}
        revealSignal={archiveRevealSignal}
        error={null}
        editable={!exporting}
        submitsExport={ready}
        onEnter={() => archiveFieldEntered("archive_password")}
        onChange={(password) => {
          archivePasswordGen.clearFailed();
          setArchiveFields((current) => ({ ...current, password }));
        }}
      >
        {archivePasswordGen.failed ? (
          <Warning>{t("action.generate_password_failed")}</Warning>
        ) : null}
        <PasswordWeaknessNotice weakness={archiveWeakness} />
      </ExportPasswordField>
      <ExportPasswordField
        inputRef={archiveConfirmRef}
        label={t("vault.export.dialog.seven_zip_new_password_confirm")}
        autoComplete="password-new"
        value={archiveFields.confirm}
        error={archiveMismatch ? t(createVaultErrorI18nKey("password_mismatch")) : null}
        editable={!exporting}
        submitsExport={ready}
        onEnter={() => archiveFieldEntered("archive_confirm")}
        onChange={(confirm) => setArchiveFields((current) => ({ ...current, confirm }))}
      />
    </View>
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
    <View style={styles.footer}>
      <JobProgressBar
        progress={running.progress}
        startedAt={running.startedAt}
        label={t("vault.export.dialog.title")}
        copy={VAULT_EXPORT_PROGRESS_COPY}
      />
      <Text style={typography.caption}>{t("vault.export.dialog.background_note")}</Text>
    </View>
  ) : null;

  return (
    <Modal
      open={open}
      title={t("vault.export.dialog.title")}
      titleIcon="download"
      contextTitle={vault.displayName}
      onClose={() => {
        onClose();
      }}
      dismissible
      panelClassName="max-w-2xl"
      footer={
        <ModalFooterActions layout="confirm">
          {running ? (
            <JobStopButton
              stoppingSince={running.stoppingSince}
              stoppable={running.progress?.stoppable ?? true}
              onStop={onStop}
              label={t("vault.export.dialog.stop")}
              stoppingLabel={t("vault.export.dialog.stopping")}
            />
          ) : (
            <Button
              label={t("vault.export.dialog.confirm")}
              variant="primary"
              disabled={!ready}
              onPress={confirm}
            />
          )}
        </ModalFooterActions>
      }
    >
      <View style={styles.body}>
        <Text style={[typography.caption, { color: colors.onSurfaceVariant }]}>
          {t("vault.export.dialog.format_help")}
        </Text>
        {filenameKind === "adjusted" ? (
          <Text style={[typography.caption, { color: colors.onSurfaceVariant }]}>
            {t("vault.export.filename_sanitized", { filename })}
          </Text>
        ) : null}
        {filenameKind === "fallback" ? (
          <Text style={[typography.caption, { color: colors.onErrorContainer }]}>
            {t("vault.export.invalid_filename")}
          </Text>
        ) : null}
        <View accessibilityRole="radiogroup" style={styles.radios}>
          <PolicyRadioOption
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
                <View style={styles.footer}>
                  <ExportFolderField
                    folder={folders.store_zip}
                    hint={folderHint("store_zip")}
                    disabled={exporting}
                  />
                  <Text style={[typography.caption, { color: colors.onSurfaceVariant }]}>
                    {t("vault.export.dialog.zip_no_compression")}
                  </Text>
                  <ExportFolderListsSwitch
                    value={storeFolderLists}
                    disabled={exporting}
                    onValueChange={setStoreFolderLists}
                  />
                  <ExportBackupsSwitch
                    value={storeBackups}
                    disabled={exporting}
                    onValueChange={setStoreBackups}
                  />
                </View>
              )
            }
          />
          <PolicyRadioOption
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
            primaryInputRef={sevenZipPasswordRef}
            footer={
              format === "seven_zip" && runningPanel ? (
                runningPanel
              ) : (
                <View style={styles.footer}>
                  {passwordField("seven_zip", t("vault.export.dialog.seven_zip_password_help"))}
                  <FieldLabel>{t("vault.export.dialog.seven_zip_archive_password")}</FieldLabel>
                  <RadioGroup>
                    <PolicyRadioOption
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
                      value="own"
                      checked={archiveFields.choice === "own"}
                      title={t("vault.export.dialog.seven_zip_archive_own")}
                      description={t("vault.export.dialog.seven_zip_archive_own_desc")}
                      disabled={exporting}
                      attention={sevenZipNewPasswordPending(archiveFields) !== null}
                      onSelect={chooseArchiveOwn}
                      primaryInputRef={archivePasswordRef}
                      footer={archiveOwnFields}
                    />
                  </RadioGroup>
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
                </View>
              )
            }
          />
          <PolicyRadioOption
            value="plain_zip"
            checked={format === "plain_zip"}
            title={t("vault.export.option.plain_zip")}
            description={t(
              plainAvailable
                ? "vault.export.option.plain_zip_desc"
                : "vault.export.option.plain_zip_android",
            )}
            badge="insecure"
            tone="insecure"
            disabled={exporting ? format !== "plain_zip" : !plainAvailable}
            attention={
              plainAvailable && (passwordPending("plain_zip") !== null || passwordError !== null)
            }
            onSelect={() => {
              if (!exporting && plainAvailable) chooseFormat("plain_zip");
            }}
            primaryInputRef={plainPasswordRef}
            footer={
              !plainAvailable ? null : format === "plain_zip" && runningPanel ? (
                runningPanel
              ) : (
                <View style={styles.footer}>
                  {passwordField("plain_zip", t("vault.export.dialog.plain_zip_password_help"))}
                  <ExportFolderField
                    folder={folders.plain_zip}
                    hint={folderHint("plain_zip")}
                    disabled={exporting}
                  />
                  {includeSwitches("plain_zip")}
                </View>
              )
            }
          />
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  body: { gap: spacing.md },
  radios: { gap: spacing.sm },
  footer: { gap: spacing.sm },
  passwordBlock: { gap: spacing.xs },
});
