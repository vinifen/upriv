import { Button, Modal } from "@/components/ui";
import { useTranslation } from "@/i18n";

/** What Delete now ends early: a delete of a vault, its backups, files inside it, or a data folder. */
export type DeleteNowSubject = "vault" | "backups" | "files" | "data_folder";

interface DeleteNowModalProps {
  open: boolean;
  subject: DeleteNowSubject;
  /** The subject's name, under the title. */
  contextTitle?: string;
  /** Z-index / stacking layer override for the modal backdrop. */
  rootClassName?: string;
  onCancel: () => void;
  onConfirm: () => void;
}

const TITLE_KEYS = {
  vault: "modal.delete_now.title",
  backups: "modal.delete_now.title_backups",
  files: "modal.delete_now.title_files",
  data_folder: "modal.delete_now.title_data_folder",
} as const;

/**
 * Delete now always asks first: the files it has not reached go without an
 * overwrite, so their bytes stay on the disk until it reuses the space. It
 * stacks above the window that asked for it (the Backups window).
 */
export function DeleteNowModal({
  open,
  subject,
  contextTitle,
  rootClassName = "z-[130]",
  onCancel,
  onConfirm,
}: DeleteNowModalProps) {
  const { t } = useTranslation();
  return (
    <Modal
      open={open}
      title={t(TITLE_KEYS[subject])}
      titleIcon="trash"
      contextTitle={contextTitle}
      onClose={onCancel}
      panelClassName="max-w-md"
      rootClassName={rootClassName}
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
