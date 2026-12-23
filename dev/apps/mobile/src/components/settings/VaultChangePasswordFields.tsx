import { useState } from "react";
import {
  createVaultErrorI18nKey,
  requireVaultConfigEditLockedI18nKey,
  type ChangePasswordFieldsState,
  type PasswordWeakness,
} from "@upriv/shared";
import { useOptionalPasswordSettings } from "@/features/system/settings";
import { useGeneratePassword } from "@/hooks/useGeneratePassword";
import { useOpeningFocus } from "@/hooks/useOpeningFocus";
import { useTranslation } from "@/i18n";
import { View } from "react-native";
import { PasswordWeaknessNotice } from "@/components/ui";
import { spacing } from "@/theme/tokens";
import {
  FieldHint,
  FieldLabel,
  FieldLabelRow,
  GeneratePasswordButton,
  PasswordInput,
  SwitchRow,
  Warning,
} from "./settingsFields";

export function VaultChangePasswordFields({
  fields,
  onChange,
  backUpFirst,
  onBackUpFirstChange,
  weaknesses,
  vaultText = [],
  passwordFieldError,
  error,
  blocked = false,
}: {
  fields: ChangePasswordFieldsState;
  onChange: (patch: Partial<ChangePasswordFieldsState>) => void;
  /** **Back up first**: on each time the window opens. */
  backUpFirst: boolean;
  onBackUpFirstChange: (on: boolean) => void;
  /** What is wrong with the new password; empty when nothing is. */
  weaknesses: readonly PasswordWeakness[];
  /** Public text of this vault so generated passwords stay clear of it. */
  vaultText?: readonly string[];
  passwordFieldError?: string | null;
  error?: string | null;
  /** Blocked when the vault is not strictly closed (`vault_closed` gate). */
  blocked?: boolean;
}) {
  const { t } = useTranslation();
  const passwordSettings = useOptionalPasswordSettings();
  const currentPasswordRef = useOpeningFocus(fields.currentPassword);
  const [newRevealSignal, setNewRevealSignal] = useState(0);
  const passwordGen = useGeneratePassword({
    length: passwordSettings.generated_vault_length,
    vaultText,
    avoidPassword: fields.currentPassword,
    onGenerated: (newPassword) => {
      onChange({ newPassword, confirmPassword: "" });
      setNewRevealSignal((count) => count + 1);
    },
  });
  const passwordsMatch =
    fields.newPassword.length > 0 && fields.newPassword === fields.confirmPassword;

  return (
    <View style={{ gap: spacing.md }}>
      {blocked ? (
        <FieldHint>{t(requireVaultConfigEditLockedI18nKey("action.change_password"))}</FieldHint>
      ) : null}
      <FieldLabel disabled={blocked}>{t("vault.change_password.current")}</FieldLabel>
      <PasswordInput
        ref={currentPasswordRef}
        value={fields.currentPassword}
        disabled={blocked}
        invalid={Boolean(passwordFieldError)}
        onChangeText={(currentPassword) => onChange({ currentPassword })}
        autoCapitalize="none"
        autoCorrect={false}
      />
      {passwordFieldError ? <Warning>{passwordFieldError}</Warning> : null}
      <FieldLabelRow
        label={t("vault.change_password.new")}
        disabled={blocked}
        action={
          passwordGen.available ? (
            <GeneratePasswordButton
              disabled={blocked}
              busy={passwordGen.busy}
              onPress={passwordGen.generate}
            />
          ) : undefined
        }
      />
      <PasswordInput
        value={fields.newPassword}
        revealSignal={newRevealSignal}
        disabled={blocked}
        onChangeText={(newPassword) => {
          passwordGen.clearFailed();
          onChange({ newPassword });
        }}
        autoCapitalize="none"
        autoCorrect={false}
      />
      {passwordGen.failed ? <Warning>{t("action.generate_password_failed")}</Warning> : null}
      <PasswordWeaknessNotice weaknesses={weaknesses} />
      <FieldLabel disabled={blocked}>{t("vault.change_password.confirm")}</FieldLabel>
      <PasswordInput
        value={fields.confirmPassword}
        disabled={blocked}
        onChangeText={(confirmPassword) => onChange({ confirmPassword })}
        autoCapitalize="none"
        autoCorrect={false}
      />
      {fields.confirmPassword.length > 0 && !passwordsMatch ? (
        <Warning>{t(createVaultErrorI18nKey("password_mismatch"))}</Warning>
      ) : null}
      {fields.newPassword.length > 0 && fields.newPassword === fields.currentPassword ? (
        <Warning>{t("vault.change_password.same_as_current")}</Warning>
      ) : null}
      <SwitchRow
        label={t("vault.change_password.backup_switch")}
        hint={t("vault.change_password.backup_note")}
        value={backUpFirst}
        disabled={blocked}
        onValueChange={onBackUpFirstChange}
      />
      {!backUpFirst ? <Warning>{t("vault.change_password.backup_off_warn")}</Warning> : null}
      {error ? <Warning>{error}</Warning> : null}
    </View>
  );
}
