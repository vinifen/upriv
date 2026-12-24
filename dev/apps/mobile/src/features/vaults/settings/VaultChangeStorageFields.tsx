import { View } from "react-native";
import {
  plainFolderNote,
  requireVaultConfigEditLockedI18nKey,
  type ChangeStorageFieldsState,
  type VaultStorage,
} from "@upriv/shared";
import { useUnlockedDestination } from "@upriv/shared/react";
import { useOpeningFocus } from "@/hooks/useOpeningFocus";
import { useTranslation } from "@/i18n";
import { rpcVaultUnlockedDestination } from "@/lib/rpc";
import { spacing } from "@/theme/tokens";
import {
  FieldHint,
  FieldLabel,
  PasswordInput,
  UnlockedFolderLineView,
} from "@/components/settings";
import { Warning } from "@/components/settings/settingsFields";
import { VaultSettingsStorageSection } from "./vaultSettingsForm";

/**
 * The Storage screen, as every change screen lays out (desktop parity): what
 * the change does, the vault's password, which seals the choice, then the two
 * options with the folder plain text would fill on this device.
 */
export function VaultChangeStorageFields({
  vaultId,
  current,
  blocked,
  fields,
  onChange,
  passwordFieldError,
  error,
  onEnter,
}: {
  vaultId: string;
  /** The copy in `config.toml`, which the screen starts from. */
  current: VaultStorage;
  /** Blocked when the vault is not strictly closed (`vault_closed` gate). */
  blocked: boolean;
  fields: ChangeStorageFieldsState;
  onChange: (patch: Partial<ChangeStorageFieldsState>) => void;
  /** Wrong password: shown under that field. */
  passwordFieldError?: string | null;
  error?: string | null;
  /** Return in the password: the window's primary action. */
  onEnter: () => void;
}) {
  const { t } = useTranslation();
  const passwordRef = useOpeningFocus(fields.password);
  const destination = useUnlockedDestination(
    rpcVaultUnlockedDestination,
    vaultId,
    "plain_text",
    !blocked,
  );
  const unchanged =
    fields.storage.mode === current.mode && fields.storage.plain_files === current.plain_files;

  return (
    <View style={{ gap: spacing.md }}>
      {blocked ? (
        <FieldHint>{t(requireVaultConfigEditLockedI18nKey("action.change_storage"))}</FieldHint>
      ) : null}
      <VaultSettingsStorageSection
        config={fields.storage}
        disabled={blocked}
        onChange={(patch) => onChange({ storage: { ...fields.storage, ...patch } })}
        aboveChoice={
          <>
            <FieldLabel disabled={blocked}>{t("vault.change_storage.password")}</FieldLabel>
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
          </>
        }
        plainNote={
          <UnlockedFolderLineView
            checking={destination.checking}
            line={destination.answer ? plainFolderNote(destination.answer) : null}
            checkingKey="modal.storage.note.checking"
          />
        }
      />
      <FieldHint>{t("vault.change_storage.no_conversion")}</FieldHint>
      {unchanged && fields.password.length > 0 ? (
        <Warning>{t("vault.change_storage.same_as_current")}</Warning>
      ) : null}
      {error ? <Warning>{error}</Warning> : null}
    </View>
  );
}
