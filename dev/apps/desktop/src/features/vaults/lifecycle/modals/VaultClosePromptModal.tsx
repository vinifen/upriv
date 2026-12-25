import { useEffect } from "react";
import {
  vaultClosePromptBodyKey,
  vaultClosePromptTitleKey,
  type VaultClosePrompt,
} from "@upriv/shared";
import { useOperationLimit } from "@upriv/shared/react";
import { Button, Modal } from "@/components/ui";
import { useTranslation } from "@/i18n";

interface VaultClosePromptModalProps {
  prompt: VaultClosePrompt | null;
  /** The vault's name when the prompt is for one vault. */
  vaultName?: string;
  saving: boolean;
  /** Why the last save did not finish. */
  error: string | null;
  onCancel: () => void;
  onDiscard: () => void;
  onSave: () => void;
  onSaveTimeout: () => void;
  /** Import: stop storing the files still waiting, then close once the current one lands. */
  onCancelImport: () => void;
}

/**
 * Asks from the vault list before a close, for one vault or every open one,
 * and leaves the file manager where it is: unsaved drafts are saved or
 * discarded; a running import keeps the vault open or is cut short.
 */
export function VaultClosePromptModal({
  prompt,
  vaultName,
  saving,
  error,
  onCancel,
  onDiscard,
  onSave,
  onSaveTimeout,
  onCancelImport,
}: VaultClosePromptModalProps) {
  const { t } = useTranslation();
  const open = prompt !== null;
  const limit = useOperationLimit(open && saving);

  useEffect(() => {
    if (limit.timedOut) onSaveTimeout();
  }, [limit.timedOut, onSaveTimeout]);

  if (!prompt) return null;
  const unsaved = prompt.blocker === "unsaved";

  return (
    <Modal
      open={open}
      title={t(vaultClosePromptTitleKey(prompt))}
      contextTitle={prompt.all ? undefined : vaultName}
      titleIcon="file"
      onClose={onCancel}
      panelClassName="max-w-md"
      rootClassName="z-[130]"
      footer={
        unsaved ? (
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" size="sm" disabled={saving} onClick={onCancel}>
              {t("action.cancel")}
            </Button>
            <Button variant="danger" size="sm" disabled={saving} onClick={onDiscard}>
              {t("modal.file_manager.unsaved.discard_all")}
            </Button>
            <Button variant="primary" size="sm" disabled={saving} onClick={onSave}>
              {t("modal.file_manager.unsaved.save_all")}
            </Button>
          </div>
        ) : (
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="danger" size="sm" onClick={onCancelImport}>
              {t("modal.file_manager.import_in_progress.lock_and_cancel")}
            </Button>
            <Button variant="primary" size="sm" onClick={onCancel}>
              {t("modal.file_manager.import_in_progress.keep_unlocked")}
            </Button>
          </div>
        )
      }
    >
      <p className="text-sm leading-relaxed text-on-surface-variant">
        {t(vaultClosePromptBodyKey(prompt))}
      </p>
      {error ? (
        <p role="alert" className="mt-3 text-sm leading-relaxed text-error">
          {error}
        </p>
      ) : null}
    </Modal>
  );
}
