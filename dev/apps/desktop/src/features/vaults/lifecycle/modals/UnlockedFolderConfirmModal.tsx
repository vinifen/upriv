import { plainFolderClassI18nKey, type PlainFolderClass } from "@upriv/shared";
import { Button, Modal } from "@/components/ui";
import { useTranslation } from "@/i18n";

export interface UnlockedFolderConfirmPrompt {
  vaultId: string;
  path: string;
  folderClass: PlainFolderClass | null;
  plain: boolean;
}

interface UnlockedFolderConfirmModalProps {
  prompt: UnlockedFolderConfirmPrompt | null;
  vaultName: string | null;
  busy: boolean;
  onApprove: () => void;
  onReject: () => void;
}

/**
 * Shown after unlock when an unlocked-folder switch or destination path is not
 * yet sealed inside the vault's encrypted index on this device. Nothing is
 * mounted or extracted to disk until the user explicitly confirms.
 */
export function UnlockedFolderConfirmModal({
  prompt,
  vaultName,
  busy,
  onApprove,
  onReject,
}: UnlockedFolderConfirmModalProps) {
  const { t } = useTranslation();
  const warningKey = prompt?.folderClass ? plainFolderClassI18nKey(prompt.folderClass) : null;
  return (
    <Modal
      open={prompt !== null}
      title={t("unlocked_folder.confirm.title")}
      titleIcon="folder"
      contextTitle={vaultName ?? undefined}
      onClose={onReject}
      dismissible={false}
      panelClassName="max-w-md"
      rootClassName="z-[140]"
      footer={
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="ghost" size="sm" disabled={busy} onClick={onReject}>
            {t(
              prompt?.plain
                ? "unlocked_folder.confirm.choose_another"
                : "unlocked_folder.confirm.reject",
            )}
          </Button>
          <Button variant="primary" size="sm" disabled={busy} onClick={onApprove}>
            {t(busy ? "unlocked_folder.confirm.busy" : "unlocked_folder.confirm.approve")}
          </Button>
        </div>
      }
    >
      {prompt ? (
        <div className="space-y-3 text-sm leading-relaxed text-on-surface-variant">
          <p>
            {t(
              prompt.plain
                ? "unlocked_folder.confirm.body_plain"
                : "unlocked_folder.confirm.body_encrypted",
            )}
          </p>
          <p className="break-all rounded-md bg-surface-container-high px-3 py-2 font-mono text-xs text-on-surface">
            {prompt.path}
          </p>
          {warningKey ? (
            <p className="rounded-md border border-outline-variant bg-surface-container px-3 py-2 text-xs text-on-surface">
              {t(warningKey)}
            </p>
          ) : null}
        </div>
      ) : null}
    </Modal>
  );
}
