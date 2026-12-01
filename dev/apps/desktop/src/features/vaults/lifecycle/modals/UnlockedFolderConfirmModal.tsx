import { useEffect, useState } from "react";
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
  onApprove: (dontAskAgain: boolean) => void;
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
  const [dontAskAgain, setDontAskAgain] = useState(false);
  const promptKey = prompt ? `${prompt.vaultId}:${prompt.path}` : null;

  useEffect(() => {
    setDontAskAgain(false);
  }, [promptKey]);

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
          <Button
            variant="primary"
            size="sm"
            disabled={busy}
            onClick={() => onApprove(dontAskAgain)}
          >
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
          <p className="text-xs leading-relaxed text-on-surface-variant">
            {t(
              prompt.plain
                ? "unlocked_folder.confirm.detail_plain"
                : "unlocked_folder.confirm.detail_encrypted",
            )}
          </p>
          {warningKey ? (
            <p className="rounded-md border border-outline-variant bg-surface-container px-3 py-2 text-xs text-on-surface">
              {t(warningKey)}
            </p>
          ) : null}
          <div className="flex flex-col gap-1 pt-1">
            <label className="flex cursor-pointer items-center gap-2 text-sm text-on-surface-variant">
              <input
                type="checkbox"
                checked={dontAskAgain}
                disabled={busy}
                onChange={(event) => setDontAskAgain(event.target.checked)}
                className="h-4 w-4 shrink-0 rounded border-outline-variant/50 bg-surface-container-high text-accent focus:ring-accent/40"
              />
              {t("unlocked_folder.confirm.dont_ask")}
            </label>
            {dontAskAgain ? (
              <p className="text-xs leading-relaxed text-on-surface-variant">
                {t("unlocked_folder.confirm.dont_ask_hint")}
              </p>
            ) : null}
          </div>
        </div>
      ) : null}
    </Modal>
  );
}
