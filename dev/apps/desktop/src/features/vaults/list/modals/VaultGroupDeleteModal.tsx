import { Button, Modal } from "@/components/ui";
import { useWindowSave } from "@upriv/shared/react";
import { useAppSettingsContext } from "@/features/system/settings";
import { useTranslation } from "@/i18n";
import { desktopErrorI18nKey } from "@/lib/errorMessages";
import type { VaultGroup } from "@upriv/shared";

interface VaultGroupDeleteModalProps {
  /** The group the window is open for; it stays set after that group left the list. */
  groupId: string | null;
  group: VaultGroup | null;
  onClose: () => void;
  onDelete: () => Promise<void>;
  /** List toast. */
  onNotice: (message: string) => void;
  onBusyTimeout?: () => void;
}

/**
 * Delete group, from the last entry of the group's Settings menu, as Delete
 * vault is from a vault's: the group goes, its vaults stay.
 */
export function VaultGroupDeleteModal({
  groupId,
  group,
  onClose,
  onDelete,
  onNotice,
  onBusyTimeout,
}: VaultGroupDeleteModalProps) {
  const { t } = useTranslation();
  const { reportDataFolderIntegrityFailure } = useAppSettingsContext();
  const { busy, failure, run } = useWindowSave({
    windowKey: groupId,
    onClose,
    onNotice,
    onTimeout: onBusyTimeout,
    onDataFolderLost: (error) => void reportDataFolderIntegrityFailure(error),
    t,
    errorKey: desktopErrorI18nKey,
  });

  if (!group) return null;

  return (
    <Modal
      open
      title={t("vault.group.settings.delete")}
      titleIcon="trash"
      contextTitle={group.displayName}
      onClose={onClose}
      panelClassName="max-w-md"
      footer={
        <div className="space-y-3">
          {failure ? (
            <p role="alert" className="text-sm text-on-error-container">
              {failure}
            </p>
          ) : null}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="md" onClick={onClose}>
              {t("action.cancel")}
            </Button>
            <Button
              variant="danger"
              size="md"
              disabled={busy}
              onClick={() => run(onDelete, t("toast.group_deleted", { name: group.displayName }))}
            >
              {t("vault.group.settings.delete")}
            </Button>
          </div>
        </div>
      }
    >
      <div className="space-y-3">
        <p className="text-sm text-on-surface-variant">{t("vault.group.settings.delete_help")}</p>
        <p className="text-sm text-on-surface-variant">
          {t("vault.group.settings.delete_confirm")}
        </p>
      </div>
    </Modal>
  );
}
