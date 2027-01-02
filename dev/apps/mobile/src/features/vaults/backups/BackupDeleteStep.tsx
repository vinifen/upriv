import { useState } from "react";
import { StyleSheet } from "react-native";
import {
  DELETE_MODE_I18N,
  backupDeleteConfirmPhrase,
  fileNameOfPath,
  matchesBackupDeleteConfirmation,
  type DeleteMode,
} from "@upriv/shared";
import { ThemedInput } from "@/components/settings";
import { Button, ModalFooterActions } from "@/components/ui";
import { RevealedView } from "@/components/ui/RevealScrollView";
import { Text } from "@/components/ui/Text";
import { useTranslation } from "@/i18n";
import { useTheme } from "@/theme";
import { radii, spacing } from "@/theme/tokens";

interface BackupDeleteStepProps {
  vaultId: string;
  /** The backups to delete, by key. */
  keys: readonly string[];
  /** The vault's Overwriting setting, which the delete goes by. */
  mode: DeleteMode;
  /** Deleting backups is not allowed now. */
  disabled: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

/** What a delete of backups takes, and the vault's ID with their number typed to confirm it. */
export function BackupDeleteStep({
  vaultId,
  keys,
  mode,
  disabled,
  onConfirm,
  onCancel,
}: BackupDeleteStepProps) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  const [typed, setTyped] = useState("");
  return (
    <RevealedView style={[styles.card, { backgroundColor: colors.surfaceContainer }]}>
      <Text style={typography.bodyMuted}>
        {keys.length === 1
          ? t("modal.backup.delete_list_one", { name: unbrokenName(keys[0]) })
          : t("modal.backup.delete_list", {
              count: String(keys.length),
              names: keys.map(unbrokenName).join(", "),
            })}
      </Text>
      <Text style={typography.bodyMuted}>
        {t("modal.delete_mode.in_use", { mode: t(DELETE_MODE_I18N[mode].title) })}
      </Text>
      <Text style={typography.bodyMuted}>{t("modal.backup.delete_confirm")}</Text>
      <Text style={typography.mono}>{backupDeleteConfirmPhrase(vaultId, keys.length)}</Text>
      <ThemedInput
        value={typed}
        onChangeText={setTyped}
        accessibilityLabel={t("modal.backup.delete_confirm")}
        autoCorrect={false}
        autoCapitalize="none"
        importantForAutofill="no"
      />
      <ModalFooterActions layout="dialog">
        <Button label={t("action.cancel")} variant="ghost" size="sm" onPress={onCancel} />
        <Button
          label={t("action.delete")}
          variant="danger"
          size="sm"
          disabled={disabled || !matchesBackupDeleteConfirmation(typed, vaultId, keys.length)}
          onPress={onConfirm}
        />
      </ModalFooterActions>
    </RevealedView>
  );
}

/**
 * A backup's file name with non-breaking hyphens, so a line never ends inside
 * it: the name moves to the next line whole.
 */
function unbrokenName(key: string): string {
  return fileNameOfPath(key).replaceAll("-", "\u2011");
}

const styles = StyleSheet.create({
  card: {
    borderRadius: radii.md,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.lg,
    gap: spacing.sm,
  },
});
