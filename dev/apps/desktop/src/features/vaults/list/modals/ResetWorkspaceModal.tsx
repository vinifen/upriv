import {
  VAULT_SETTINGS_MENU_ICON,
  type VaultListItem,
  type VaultPipelineListStatus,
} from "@upriv/shared";
import { useWorkspaceReset, type WorkspaceResetBlock } from "@upriv/shared/react";
import { Button, Modal } from "@/components/ui";
import { useTranslation, type I18nKey } from "@/i18n";
import { desktopErrorI18nKey } from "@/lib/errorMessages";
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
      contextTitle={vault.displayName}
      onClose={resetting ? () => {} : onClose}
      dismissible={!resetting}
      panelClassName="max-w-md"
      footer={
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="ghost" size="md" disabled={resetting} onClick={onClose}>
            {t("action.cancel")}
          </Button>
          <Button variant="danger" size="md" disabled={!canSubmit} onClick={handleReset}>
            {t("modal.reset_workspace.action")}
          </Button>
        </div>
      }
    >
      <div className="space-y-3">
        <p className="text-sm leading-relaxed text-on-surface-variant">
          {t("modal.reset_workspace.body")}
        </p>
        {unsaved > 0 && blocked !== "closed" ? (
          <p
            className="rounded-md bg-tertiary-container/15 px-3 py-2 text-sm leading-relaxed text-on-surface"
            role="status"
          >
            {unsaved === 1
              ? t("modal.reset_workspace.unsaved_one")
              : t("modal.reset_workspace.unsaved", { count: unsaved })}
          </p>
        ) : null}
        {blocked !== null ? (
          <p
            className="rounded-md bg-error-container/10 px-3 py-2 text-sm leading-relaxed text-on-error-container"
            role="status"
          >
            {t(BLOCKED_KEYS[blocked])}
          </p>
        ) : null}
        {error !== null ? (
          <p
            className="rounded-md bg-error-container/10 px-3 py-2 text-sm leading-relaxed text-on-error-container"
            role="alert"
          >
            {t(desktopErrorI18nKey(error, "error.unexpected"))}
          </p>
        ) : null}
      </div>
    </Modal>
  );
}
