import { Text } from "react-native";
import { Button, Modal, ModalFooterActions } from "@/components/ui";
import { useTranslation } from "@/i18n";
import { useTheme } from "@/theme";

/** What Delete now ends early: a delete of the vault, its backups, or files inside it. */
export type DeleteNowSubject = "vault" | "backups" | "files";

interface DeleteNowModalProps {
  open: boolean;
  subject: DeleteNowSubject;
  /** The vault's name, under the title. */
  contextTitle?: string;
  onCancel: () => void;
  onConfirm: () => void;
}

/**
 * Delete now always asks first: the files it has not reached go without an
 * overwrite, so their bytes stay on the disk until it reuses the space. It
 * shows above the window that asked for it (the Backups window).
 */
export function DeleteNowModal({
  open,
  subject,
  contextTitle,
  onCancel,
  onConfirm,
}: DeleteNowModalProps) {
  const { t } = useTranslation();
  const { typography, colors } = useTheme();
  return (
    <Modal
      open={open}
      title={t(
        subject === "vault"
          ? "modal.delete_now.title"
          : subject === "backups"
            ? "modal.delete_now.title_backups"
            : "modal.delete_now.title_files",
      )}
      titleIcon="trash"
      contextTitle={contextTitle}
      panelClassName="max-w-md"
      onClose={onCancel}
      footer={
        <ModalFooterActions layout="dialog">
          <Button label={t("action.cancel")} variant="ghost" size="sm" onPress={onCancel} />
          <Button
            label={t("modal.delete_now.confirm")}
            variant="danger"
            size="sm"
            onPress={onConfirm}
          />
        </ModalFooterActions>
      }
    >
      <Text style={[typography.body, { color: colors.onSurfaceVariant }]}>
        {t("modal.delete_now.body")}
      </Text>
    </Modal>
  );
}
