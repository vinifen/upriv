import { View } from "react-native";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";
import {
  VAULT_SETTINGS_MENU_ICON,
  type VaultListItem,
  type VaultPipelineListStatus,
} from "@upriv/shared";
import { useWorkspaceReset, type WorkspaceResetBlock } from "@upriv/shared/react";
import { Button, Modal, ModalFooterActions } from "@/components/ui";
import { Text } from "@/components/ui/Text";
import { useTranslation, type I18nKey } from "@/i18n";
import { mobileErrorI18nKey } from "@/lib/errorMessages";
import { useVaultFileSystemService } from "@/platform/services";

interface ResetWorkspaceModalProps {
  /** The vault whose workspace reset modal is open; `null` keeps it closed. */
  vault: VaultListItem | null;
  pipelineListStatus: VaultPipelineListStatus;
  onClose: () => void;
  /** Called once the default layout is written and the workspace is reset. */
  onReset: () => void;
}

const BLOCKED_KEYS: Record<WorkspaceResetBlock, I18nKey> = {
  importing: "modal.reset_workspace.importing",
  too_new: "modal.reset_workspace.too_new",
  closed: "modal.reset_workspace.closed",
};

/**
 * Confirms resetting an open vault's file-manager workspace layout back to
 * defaults without changing any file inside the vault.
 */
export function ResetWorkspaceModal({ vault, ...props }: ResetWorkspaceModalProps) {
  if (!vault) return null;
  return <ResetWorkspaceWindow key={vault.id} vault={vault} {...props} />;
}

function ResetWorkspaceWindow({
  vault,
  pipelineListStatus,
  onClose,
  onReset,
}: Omit<ResetWorkspaceModalProps, "vault"> & { vault: VaultListItem }) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  const fs = useVaultFileSystemService();
  const { checking, blocked, unsaved, resetting, error, reset } = useWorkspaceReset(
    vault.id,
    vault,
    pipelineListStatus,
    fs,
  );

  const canSubmit = !checking && blocked === null && !resetting;

  const handleReset = () => {
    if (!canSubmit) return;
    void reset().then((ok) => {
      if (ok) onReset();
    });
  };

  return (
    <Modal
      open
      title={t("modal.reset_workspace.title")}
      titleIcon={VAULT_SETTINGS_MENU_ICON.reset_workspace}
      size="question"
      contextTitle={vault.displayName}
      onClose={resetting ? () => {} : onClose}
      dismissible={!resetting}
      footer={
        <ModalFooterActions layout="dialog">
          <Button
            label={t("action.cancel")}
            variant="ghost"
            disabled={resetting}
            onPress={onClose}
          />
          <Button
            label={t("modal.reset_workspace.action")}
            variant="danger"
            disabled={!canSubmit}
            onPress={handleReset}
          />
        </ModalFooterActions>
      }
    >
      <View style={{ gap: spacing.md }}>
        <Text style={typography.bodyMuted}>{t("modal.reset_workspace.body")}</Text>
        {unsaved > 0 && blocked !== "closed" ? (
          <Text
            accessibilityRole="alert"
            style={[typography.body, { color: colors.onErrorContainer }]}
          >
            {unsaved === 1
              ? t("modal.reset_workspace.unsaved_one")
              : t("modal.reset_workspace.unsaved", { count: unsaved })}
          </Text>
        ) : null}
        {blocked !== null ? (
          <Text style={[typography.body, { color: colors.onErrorContainer }]}>
            {t(BLOCKED_KEYS[blocked])}
          </Text>
        ) : null}
        {error !== null ? (
          <Text
            accessibilityRole="alert"
            style={[typography.body, { color: colors.onErrorContainer }]}
          >
            {t(mobileErrorI18nKey(error, "error.unexpected"))}
          </Text>
        ) : null}
      </View>
    </Modal>
  );
}
