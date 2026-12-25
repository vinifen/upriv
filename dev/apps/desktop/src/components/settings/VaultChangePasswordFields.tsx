import { useId, useRef } from "react";
import {
  requireVaultConfigEditLockedI18nKey,
  type ChangePasswordFieldsState,
  type PasswordWeakness,
} from "@upriv/shared";
import { useOptionalPasswordSettings } from "@/features/system/settings";
import { useGeneratePassword } from "@/hooks/useGeneratePassword";
import { useTranslation } from "@/i18n";
import { createVaultErrorI18nKey } from "@/lib/errorMessages";
import {
  GeneratePasswordButton,
  PasswordInput,
  PasswordWeaknessNotice,
  SwitchRow,
} from "@/components/ui";
import { onEnterPress } from "@/lib/enterPress";
import { SettingsField } from "./vaultSettingsForm";

interface VaultChangePasswordFieldsProps {
  fields: ChangePasswordFieldsState;
  onChange: (patch: Partial<ChangePasswordFieldsState>) => void;
  /** **Back up first**: on each time the window opens. */
  backUpFirst: boolean;
  onBackUpFirstChange: (on: boolean) => void;
  /** What is wrong with the new password; `null` when nothing is. */
  weakness: PasswordWeakness | null;
  /** Public text of this vault so generated passwords stay clear of it. */
  vaultText?: readonly string[];
  /** A refused current password — ring and message on that field. */
  passwordFieldError?: string | null;
  /** Form-level failure (no room, closed vault, mismatch). */
  error?: string | null;
  /** Blocked when the vault is not strictly closed (`vault_closed` gate). */
  blocked?: boolean;
  /** Enter in the last field: the window's primary action. */
  onEnter: () => void;
}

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
}: VaultChangePasswordFieldsProps) {
  const { t } = useTranslation();
  const currentId = useId();
  const newId = useId();
  const weaknessId = useId();
  const confirmId = useId();
  const newRef = useRef<HTMLInputElement>(null);
  const confirmRef = useRef<HTMLInputElement>(null);
  const passwordSettings = useOptionalPasswordSettings();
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
    <div className="space-y-3">
      {blocked ? (
        <p className="text-xs leading-relaxed text-on-surface-variant">
          {t(requireVaultConfigEditLockedI18nKey("action.change_password"))}
        </p>
      ) : null}
      <SettingsField
        label={t("vault.change_password.current")}
        htmlFor={currentId}
        disabled={blocked}
      >
        <PasswordInput
          id={currentId}
          value={fields.currentPassword}
          autoFocus
          disabled={blocked}
          aria-invalid={passwordFieldError ? true : undefined}
          aria-errormessage={passwordFieldError ? `${currentId}-error` : undefined}
          onChange={(e) => onChange({ currentPassword: e.target.value })}
          onKeyDown={onEnterPress(() => {
            if (fields.currentPassword) newRef.current?.focus();
          })}
          autoComplete="current-password"
        />
        {passwordFieldError ? (
          <p id={`${currentId}-error`} role="alert" className="text-xs text-on-error-container">
            {passwordFieldError}
          </p>
        ) : null}
      </SettingsField>

      <SettingsField
        label={t("vault.change_password.new")}
        htmlFor={newId}
        disabled={blocked}
        labelAction={
          passwordGen.available ? (
            <GeneratePasswordButton
              disabled={blocked}
              busy={passwordGen.busy}
              onClick={passwordGen.generate}
            />
          ) : undefined
        }
      >
        <PasswordInput
          ref={newRef}
          id={newId}
          value={fields.newPassword}
          disabled={blocked}
          aria-describedby={weaknessId}
          onChange={(e) => {
            passwordGen.clearFailed();
            onChange({ newPassword: e.target.value });
          }}
          onKeyDown={onEnterPress(() => {
            if (fields.newPassword) confirmRef.current?.focus();
          })}
          autoComplete="new-password"
        />
        {passwordGen.failed ? (
          <p role="alert" className="text-xs text-on-error-container">
            {t("action.generate_password_failed")}
          </p>
        ) : null}
        <PasswordWeaknessNotice id={weaknessId} weakness={weakness} />
      </SettingsField>

      <SettingsField
        label={t("vault.change_password.confirm")}
        htmlFor={confirmId}
        disabled={blocked}
      >
        <PasswordInput
          ref={confirmRef}
          id={confirmId}
          value={fields.confirmPassword}
          confirmation
          disabled={blocked}
          onChange={(e) => onChange({ confirmPassword: e.target.value })}
          onKeyDown={onEnterPress(onEnter)}
          autoComplete="new-password"
        />
      </SettingsField>

      {fields.confirmPassword.length > 0 && !passwordsMatch ? (
        <p className="text-xs text-on-error-container">
          {t(createVaultErrorI18nKey("password_mismatch"))}
        </p>
      ) : null}
      {fields.newPassword.length > 0 && fields.newPassword === fields.currentPassword ? (
        <p className="text-xs text-on-error-container">
          {t("vault.change_password.same_as_current")}
        </p>
      ) : null}

      <SwitchRow
        checked={backUpFirst}
        disabled={blocked}
        onChange={onBackUpFirstChange}
        label={t("vault.change_password.backup_switch")}
        hint={t("vault.change_password.backup_note")}
      />
      {!backUpFirst ? (
        <p className="text-xs leading-relaxed text-on-error-container">
          {t("vault.change_password.backup_off_warn")}
        </p>
      ) : null}
      {error ? <p className="text-xs text-on-error-container">{error}</p> : null}
    </div>
  );
}
