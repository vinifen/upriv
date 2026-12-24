import { useId } from "react";
import {
  changeKdfFormCost,
  changeKdfFormIsDowngrade,
  kdfCostsEqual,
  requireVaultConfigEditLockedI18nKey,
  type ChangeKdfFieldsState,
  type KdfCost,
} from "@upriv/shared";
import { useTranslation } from "@/i18n";
import { PasswordInput } from "@/components/ui";
import { onEnterPress } from "@/lib/enterPress";
import { KdfCostFields } from "./KdfCostFields";
import { SettingsField } from "./vaultSettingsForm";

interface VaultChangeKdfFieldsProps {
  /** The vault's effort, from `store/header/vault.header`. */
  current: KdfCost;
  /** Blocked when the vault is not strictly closed (`vault_closed` gate). */
  blocked: boolean;
  fields: ChangeKdfFieldsState;
  onChange: (patch: Partial<ChangeKdfFieldsState>) => void;
  /** Wrong current password — ring and message on that field. */
  passwordFieldError?: string | null;
  error?: string | null;
  /** Enter in the password: the window's primary action. */
  onEnter: () => void;
}

/**
 * The Unlock effort screen, as every change screen lays out: what the change
 * does, the vault's password, then its choice. The footer's action takes
 * both.
 */
export function VaultChangeKdfFields({
  current,
  blocked,
  fields,
  onChange,
  passwordFieldError,
  error,
  onEnter,
}: VaultChangeKdfFieldsProps) {
  const { t } = useTranslation();
  const passwordId = useId();

  const next = changeKdfFormCost(fields);
  const changed = !kdfCostsEqual(next, current);
  const downgrade = changeKdfFormIsDowngrade(current, next);

  return (
    <div className="space-y-3">
      {blocked ? (
        <p className="text-xs leading-relaxed text-on-surface-variant">
          {t(requireVaultConfigEditLockedI18nKey("action.change_kdf"))}
        </p>
      ) : null}

      <p className="text-xs leading-relaxed text-on-surface-variant">
        {t("modal.settings.change_kdf_intro")}
      </p>
      <p className="text-xs leading-relaxed text-on-surface-variant">
        {t("vault.change_kdf.backups_note")}
      </p>

      <SettingsField label={t("vault.change_kdf.current")} htmlFor={passwordId} disabled={blocked}>
        <PasswordInput
          id={passwordId}
          value={fields.password}
          autoFocus
          disabled={blocked}
          aria-invalid={passwordFieldError ? true : undefined}
          aria-errormessage={passwordFieldError ? `${passwordId}-error` : undefined}
          onChange={(e) => onChange({ password: e.target.value })}
          onKeyDown={onEnterPress(onEnter)}
          autoComplete="current-password"
        />
        {passwordFieldError ? (
          <p id={`${passwordId}-error`} role="alert" className="text-xs text-on-error-container">
            {passwordFieldError}
          </p>
        ) : null}
      </SettingsField>

      <KdfCostFields
        value={fields}
        disabled={blocked}
        onChange={({ memory, passes }) => onChange({ memory, passes })}
      />

      {downgrade ? (
        <p className="text-xs leading-relaxed text-on-surface-variant">
          {t("vault.change_kdf.downgrade_warn")}
        </p>
      ) : null}
      {!changed && fields.password.length > 0 ? (
        <p className="text-xs text-on-error-container">{t("vault.change_kdf.same_as_current")}</p>
      ) : null}
      {error ? <p className="text-xs text-on-error-container">{error}</p> : null}
    </div>
  );
}
