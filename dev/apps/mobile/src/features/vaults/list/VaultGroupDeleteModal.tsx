import { StyleSheet, View } from "react-native";
import type { VaultGroup } from "@upriv/shared";
import { useWindowSave } from "@upriv/shared/react";
import { Button, FooterFailure, Modal, ModalFooterActions } from "@/components/ui";
import { Text } from "@/components/ui/Text";
import { useAppSettingsContext } from "@/features/app/settings";
import { useTranslation } from "@/i18n";
import { mobileErrorI18nKey } from "@/lib/errorMessages";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";

interface VaultGroupDeleteModalProps {
  group: VaultGroup | null;
  onClose: () => void;
  onDelete: (groupId: string) => Promise<void>;
  /** List toast. */
  onNotice: (message: string) => void;
  onTimeout: () => void;
}

/**
 * Delete group, from the last entry of the group's Settings menu, as Delete
 * vault is from a vault's: the group goes, its vaults stay.
 */
export function VaultGroupDeleteModal({
  group,
  onClose,
  onDelete,
  onNotice,
  onTimeout,
}: VaultGroupDeleteModalProps) {
  const { t } = useTranslation();
  const { typography } = useTheme();
  const { reportDataFolderIntegrityFailure } = useAppSettingsContext();
  const { busy, failure, run } = useWindowSave({
    windowKey: group?.id ?? null,
    onClose,
    onNotice,
    onTimeout,
    onDataFolderLost: (error) => void reportDataFolderIntegrityFailure(error),
    t,
    errorKey: (error) => mobileErrorI18nKey(error),
  });

  if (!group) return null;

  return (
    <Modal
      open
      title={t("vault.group.settings.delete")}
      titleIcon="trash"
      contextTitle={group.displayName}
      size="question"
      onClose={onClose}
      footer={
        <View style={styles.footer}>
          {failure ? <FooterFailure>{failure}</FooterFailure> : null}
          <ModalFooterActions layout="dialog">
            <Button label={t("action.cancel")} variant="ghost" onPress={onClose} />
            <Button
              label={t("vault.group.settings.delete")}
              variant="danger"
              disabled={busy}
              onPress={() =>
                run(() => onDelete(group.id), t("toast.group_deleted", { name: group.displayName }))
              }
            />
          </ModalFooterActions>
        </View>
      }
    >
      <Text style={typography.bodyMuted}>{t("vault.group.settings.delete_confirm")}</Text>
    </Modal>
  );
}

const styles = StyleSheet.create({
  footer: { gap: spacing.sm },
});
