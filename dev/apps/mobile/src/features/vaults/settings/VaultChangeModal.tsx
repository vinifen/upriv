import { useEffect, useMemo } from "react";
import { Keyboard, StyleSheet, View } from "react-native";
import {
  PASSWORD_WEAKNESS_I18N_KEYS,
  VAULT_SETTINGS_MENU_ICON,
  jobStepCopy,
  resolveVaultListStatus,
  vaultEditAllowed,
  vaultPublicText,
  vaultSettingsAreaTitleKey,
  type VaultListItem,
  type VaultPipelineListStatus,
} from "@upriv/shared";
import {
  useCloseQuestion,
  usePasswordWeakness,
  useSecondPress,
  useVaultChangeScreens,
  useVaultSettingsRead,
  type UseVaultChangeScreensOptions,
} from "@upriv/shared/react";
import {
  FieldHint,
  FieldLabel,
  PasswordInput,
  VaultChangeKdfFields,
  VaultChangePasswordFields,
} from "@/components/settings";
import {
  Button,
  ContentSkeleton,
  JobProgressBar,
  JobStopButton,
  Modal,
  WindowFooter,
} from "@/components/ui";
import { useTapNotPan } from "@/components/ui/ScrimDismiss";
import { Text } from "@/components/ui/Text";
import { useOpeningFocus } from "@/hooks/useOpeningFocus";
import { useTranslation } from "@/i18n";
import { mobileErrorI18nKey } from "@/lib/errorMessages";
import { useVaultService } from "@/platform/services";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";
import { VaultChangeStorageFields } from "./VaultChangeStorageFields";
import { VaultSettingsLoadView } from "./VaultSettingsLoadView";

interface VaultChangeModalProps extends Pick<
  UseVaultChangeScreensOptions,
  "area" | "passwordChange" | "kdfChange" | "storageChange"
> {
  vault: VaultListItem | null;
  pipeline: VaultPipelineListStatus;
  onClose: () => void;
  /** List toast. */
  onNotice: (message: string) => void;
}

/**
 * The screens of a vault's settings whose change takes its password: Change
 * password (or Finish), Unlock effort, and Storage. Each asks for a second
 * press, and its progress takes the screen's place; once the change ends, the
 * list closes the window.
 */
export function VaultChangeModal({
  vault,
  area,
  pipeline,
  passwordChange,
  kdfChange,
  storageChange,
  onClose,
  onNotice,
}: VaultChangeModalProps) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  const vaultId = vault?.id ?? null;
  const read = useVaultSettingsRead(useVaultService(), area === "storage" ? vaultId : null);
  const confirmation = useSecondPress(true);
  const screens = useVaultChangeScreens({
    vaultId,
    area,
    vaultListStatus: vault ? resolveVaultListStatus(vault, pipeline) : "closed",
    // The list row already read `header/vault.header`; unknown is not the default.
    kdf: vault?.kdf,
    storage: read.settings?.storage ?? null,
    passwordChangeUnfinished: vault?.passwordChange === "unfinished",
    passwordChange,
    kdfChange,
    storageChange,
    t,
    errorKey: (error) => mobileErrorI18nKey(error, "error.settings_save_failed"),
    notice: onNotice,
    dismissConfirm: () => dismiss(),
  });
  const { active: screen, password, kdf, storage } = screens;
  /** The change this screen started, while it runs. */
  const job = screen?.job ?? null;
  const question = useCloseQuestion({
    dirty: screen?.dirty ?? false,
    // A change running here goes on after the window closes.
    saving: job !== null,
    onClose,
    onDiscard: screen?.reset,
  });
  const { armed, disarm } = confirmation;
  const dismiss = () => {
    disarm();
    question.keepEditing();
  };
  useEffect(disarm, [area, vaultId, disarm]);
  const touch = useTapNotPan(dismiss, armed || question.asking);

  const finishPasswordRef = useOpeningFocus(
    password.finishPassword,
    area === "password" && password.mode === "finish",
  );
  const vaultText = useMemo(
    () => vaultPublicText({ displayName: vault?.displayName ?? "" }),
    [vault?.displayName],
  );
  const weakness = usePasswordWeakness(
    password.fields.newPassword,
    vaultText,
    password.fields.currentPassword,
  );

  if (!vault || !area || !screen) return null;

  const title = t(vaultSettingsAreaTitleKey(area));
  const blocked = !vaultEditAllowed("action.change_password", vault, pipeline);
  /** Finish also runs on the recovery row an unfinished change makes. */
  const finishBlocked = !vaultEditAllowed("action.finish_password_change", vault, pipeline);
  /** What the confirmation warns of: a new password that is easy to guess, or a lower effort. */
  const riskKey =
    area === "password" && weakness ? PASSWORD_WEAKNESS_I18N_KEYS[weakness] : screen.riskKey;
  const errorText = [typography.caption, { color: colors.onErrorContainer }];

  const requestClose = () => {
    if (armed) disarm();
    else question.requestClose();
  };
  /**
   * The footer's main button, and Return in a screen's last field, which
   * shows what is still missing by closing the keyboard over it.
   */
  const submit = () => {
    if (!screen.canSubmit) {
      Keyboard.dismiss();
      return;
    }
    question.keepEditing();
    confirmation.press(screen.submit);
  };

  const progress = job && (
    <View style={styles.section}>
      <JobProgressBar
        progress={job.progress}
        startedAt={job.startedAt}
        label={title}
        copy={jobStepCopy(job.progress, "job.step.unlocking")}
        stages={screen.progressStages}
      />
      {area === "kdf" && job.progress?.step === "updating_key_copies" ? (
        <FieldHint>{t("vault.change_kdf.key_copies_running")}</FieldHint>
      ) : null}
    </View>
  );

  const finishForm = () => (
    <View style={styles.section}>
      <Text style={typography.bodyMuted}>{t("vault.change_password.unfinished")}</Text>
      <Text style={typography.bodyMuted}>{t("vault.change_password.finish_help")}</Text>
      <FieldLabel disabled={finishBlocked}>{t("vault.change_password.finish_password")}</FieldLabel>
      <PasswordInput
        ref={finishPasswordRef}
        value={password.finishPassword}
        disabled={finishBlocked}
        invalid={Boolean(password.passwordFieldError)}
        onChangeText={password.editFinishPassword}
        onSubmitEditing={submit}
        returnKeyType="done"
        autoCapitalize="none"
        autoCorrect={false}
      />
      {password.passwordFieldError ? (
        <Text style={errorText} accessibilityRole="alert">
          {password.passwordFieldError}
        </Text>
      ) : null}
      {password.formError ? <Text style={errorText}>{password.formError}</Text> : null}
    </View>
  );

  const passwordForm = () => (
    <View style={styles.section}>
      <FieldHint>{t("modal.vault_settings.change_password_help")}</FieldHint>
      <Text style={[typography.bodyMuted, { color: colors.onErrorContainer }]}>
        {t("warning.password_loss")}
      </Text>
      <FieldHint>{t("vault.change_password.stop_note")}</FieldHint>
      <FieldHint>{t("vault.change_password.crash_note")}</FieldHint>
      <FieldHint>{t("vault.change_password.unreadable_note")}</FieldHint>
      <FieldHint>{t("warning.password_change_backups")}</FieldHint>
      <VaultChangePasswordFields
        key={vault.id}
        fields={password.fields}
        weakness={weakness}
        vaultText={vaultText}
        backUpFirst={password.backUpFirst}
        onBackUpFirstChange={password.setBackUpFirst}
        blocked={blocked}
        passwordFieldError={password.passwordFieldError}
        onChange={password.edit}
        error={password.formError}
        onEnter={submit}
      />
    </View>
  );

  const form = () => {
    switch (area) {
      case "password":
        return password.mode === "finish" ? finishForm() : passwordForm();
      case "kdf":
        return kdf.fields && kdf.current !== undefined ? (
          <VaultChangeKdfFields
            current={kdf.current}
            blocked={blocked}
            fields={kdf.fields}
            riskKey={kdf.riskKey}
            passwordFieldError={kdf.passwordFieldError}
            onChange={kdf.edit}
            error={kdf.formError}
            onEnter={submit}
          />
        ) : (
          // The list row has not read the header's cost yet.
          <ContentSkeleton label={t("modal.info.loading")} />
        );
      case "storage":
        return storage.fields && storage.current ? (
          <VaultChangeStorageFields
            vaultId={vault.id}
            current={storage.current}
            blocked={blocked}
            fields={storage.fields}
            passwordFieldError={storage.passwordFieldError}
            onChange={storage.edit}
            error={storage.formError}
            onEnter={submit}
          />
        ) : (
          <VaultSettingsLoadView load={read} />
        );
    }
  };

  return (
    <Modal
      open
      title={title}
      titleIcon={VAULT_SETTINGS_MENU_ICON[area]}
      contextTitle={vault.displayName}
      onClose={requestClose}
      size="page"
      footer={
        <WindowFooter
          question={question}
          line={
            armed ? (
              <>
                <Text style={typography.bodyMuted}>{t(screen.confirmKey)}</Text>
                {riskKey ? <Text style={errorText}>{t(riskKey)}</Text> : null}
              </>
            ) : null
          }
        >
          {job ? (
            <JobStopButton
              stoppingSince={job.stoppingSince}
              stoppable={job.progress?.stoppable ?? true}
              onStop={screen.stop}
            />
          ) : (
            <>
              <Button
                // As an armed Stop: red, and it says what the next press does.
                variant={armed ? "danger" : "primary"}
                label={t(armed ? screen.confirmLabelKey : screen.labelKey)}
                disabled={!screen.canSubmit}
                onPress={submit}
              />
              {armed ? (
                <Button variant="ghost" label={t("action.cancel")} onPress={disarm} />
              ) : null}
            </>
          )}
        </WindowFooter>
      }
    >
      <View style={styles.body} {...touch}>
        {progress ?? form()}
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  body: { gap: spacing.sm },
  section: { gap: spacing.md },
});
