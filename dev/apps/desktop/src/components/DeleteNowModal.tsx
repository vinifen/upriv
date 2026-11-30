import { Button, Modal } from "@/components/ui";
import { useTranslation } from "@/i18n";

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
 * stacks above the window that asked for it (the Backups window).
 */
export function DeleteNowModal({
  open,
  subject,
  contextTitle,
  onCancel,
  onConfirm,
}: DeleteNowModalProps) {
  const { t } = useTranslation();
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
      onClose={onCancel}
      panelClassName="max-w-md"
      rootClassName="z-[130]"
      footer={
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="ghost" size="sm" onClick={onCancel}>
            {t("action.cancel")}
          </Button>
          <Button variant="danger" size="sm" onClick={onConfirm}>
            {t("modal.delete_now.confirm")}
          </Button>
        </div>
      }
    >
      <p className="text-sm leading-relaxed text-on-surface-variant">
        {t("modal.delete_now.body")}
      </p>
    </Modal>
  );
}
