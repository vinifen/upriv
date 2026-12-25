import { View } from "react-native";
import {
  changeKdfFormCost,
  changeKdfFormIsDowngrade,
  kdfCostsEqual,
  requireVaultConfigEditLockedI18nKey,
  type ChangeKdfFieldsState,
  type KdfCost,
} from "@upriv/shared";
import { useOpeningFocus } from "@/hooks/useOpeningFocus";
import { useTranslation } from "@/i18n";
import { spacing } from "@/theme/tokens";
import { KdfCostFields } from "./KdfCostFields";
import { FieldHint, FieldLabel, PasswordInput, Warning } from "./settingsFields";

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
}: {
  /** The vault's effort, from `store/header/vault.header`. */
  current: KdfCost;
  /** Blocked when the vault is not strictly closed (`vault_closed` gate). */
  blocked: boolean;
  fields: ChangeKdfFieldsState;
  onChange: (patch: Partial<ChangeKdfFieldsState>) => void;
  passwordFieldError?: string | null;
  error?: string | null;
  /** Return in the password: the window's primary action. */
  onEnter: () => void;
}) {
  const { t } = useTranslation();
  const passwordRef = useOpeningFocus(fields.password);
  const next = changeKdfFormCost(fields);
  const changed = !kdfCostsEqual(next, current);
  const downgrade = changeKdfFormIsDowngrade(current, next);

  return (
    <View style={{ gap: spacing.md }}>
      {blocked ? (
        <FieldHint>{t(requireVaultConfigEditLockedI18nKey("action.change_kdf"))}</FieldHint>
      ) : null}
      <FieldHint>{t("modal.settings.change_kdf_intro")}</FieldHint>
      <FieldHint>{t("vault.change_kdf.backups_note")}</FieldHint>
      <FieldLabel disabled={blocked}>{t("vault.change_kdf.current")}</FieldLabel>
      <PasswordInput
        ref={passwordRef}
        value={fields.password}
        disabled={blocked}
        invalid={Boolean(passwordFieldError)}
        onChangeText={(password) => onChange({ password })}
        onSubmitEditing={onEnter}
        returnKeyType="done"
        autoCapitalize="none"
        autoCorrect={false}
      />
      {passwordFieldError ? <Warning>{passwordFieldError}</Warning> : null}
      <KdfCostFields
        value={fields}
        disabled={blocked}
        onChange={({ memory, passes }) => onChange({ memory, passes })}
      />
      {downgrade ? <FieldHint>{t("vault.change_kdf.downgrade_warn")}</FieldHint> : null}
      {!changed && fields.password.length > 0 ? (
        <Warning>{t("vault.change_kdf.same_as_current")}</Warning>
      ) : null}
      {error ? <Warning>{error}</Warning> : null}
    </View>
  );
}
