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
import { useRef } from "react";
import { View, type TextInput } from "react-native";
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
  weakness,
  vaultText = [],
  passwordFieldError,
  error,
  blocked = false,
  onEnter,
}: {
  fields: ChangePasswordFieldsState;
  onChange: (patch: Partial<ChangePasswordFieldsState>) => void;
  /** **Back up first**: on each time the window opens. */
  backUpFirst: boolean;
  onBackUpFirstChange: (on: boolean) => void;
  /** What is wrong with the new password; `null` when nothing is. */
  weakness: PasswordWeakness | null;
  /** Public text of this vault so generated passwords stay clear of it. */
  vaultText?: readonly string[];
  passwordFieldError?: string | null;
  error?: string | null;
  /** Blocked when the vault is not strictly closed (`vault_closed` gate). */
  blocked?: boolean;
  /** Return in the last field: the window's primary action. */
  onEnter: () => void;
}) {
  const { t } = useTranslation();
  const passwordSettings = useOptionalPasswordSettings();
  const currentPasswordRef = useOpeningFocus(fields.currentPassword);
  const newRef = useRef<TextInput>(null);
  const confirmRef = useRef<TextInput>(null);
  const passwordGen = useGeneratePassword({
    length: passwordSettings.generated_vault_length,
    vaultText,
    avoidPassword: fields.currentPassword,
    onGenerated: (newPassword) => {
      onChange({ newPassword, confirmPassword: "" });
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
        onSubmitEditing={() => {
          if (fields.currentPassword) newRef.current?.focus();
        }}
        returnKeyType="next"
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
        ref={newRef}
        value={fields.newPassword}
        disabled={blocked}
        onChangeText={(newPassword) => {
          passwordGen.clearFailed();
          onChange({ newPassword });
        }}
        onSubmitEditing={() => {
          if (fields.newPassword) confirmRef.current?.focus();
        }}
        returnKeyType="next"
        autoCapitalize="none"
        autoCorrect={false}
      />
      {passwordGen.failed ? <Warning>{t("action.generate_password_failed")}</Warning> : null}
      <PasswordWeaknessNotice weakness={weakness} />
      <FieldLabel disabled={blocked}>{t("vault.change_password.confirm")}</FieldLabel>
      <PasswordInput
        ref={confirmRef}
        value={fields.confirmPassword}
        confirmation
        disabled={blocked}
        onChangeText={(confirmPassword) => onChange({ confirmPassword })}
        onSubmitEditing={onEnter}
        returnKeyType="go"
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
