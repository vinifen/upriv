import { useEffect, useState } from "react";
import { ImportBlockedModal } from "@/components/ImportBlockedModal";
import { Button, Modal, Toast } from "@/components/ui";
import { useTranslation } from "@/i18n";
import {
  deleteTargetsBody,
  unsavedPromptBodyKey,
  unsavedPromptConfirmsAllFiles,
  unsavedPromptIsImport,
} from "@upriv/shared";
import { useOperationLimit } from "@upriv/shared/react";
import type { FileManagerApi } from "../hooks/useVaultFileManager";
import { UnclaimedFilesDialog } from "./UnclaimedFilesDialog";

interface FileManagerDialogsProps {
  fm: FileManagerApi;
  promptsOpen?: boolean;
}

export function FileManagerDialogs({ fm, promptsOpen = true }: FileManagerDialogsProps) {
  const { t } = useTranslation();
  const deleteTargets = fm.workspace.deleteTargets;
  const deleteTarget = deleteTargets.length === 1 ? deleteTargets[0]! : null;
  const unsavedPrompt = fm.workspace.unsavedPrompt;
  const isMultiFilePrompt = unsavedPromptConfirmsAllFiles(unsavedPrompt);
  const isImportInProgressPrompt = unsavedPromptIsImport(unsavedPrompt);
  const [dontAskAgain, setDontAskAgain] = useState(false);
  const saveLimit = useOperationLimit(fm.unsavedSaving);
  const { abandonUnsavedSave } = fm;

  useEffect(() => {
    if (saveLimit.timedOut) abandonUnsavedSave();
  }, [abandonUnsavedSave, saveLimit.timedOut]);

  /** The prompt holds through a save, so the files do not change under it. */
  const cancelUnsavedPrompt = () => {
    if (!fm.unsavedSaving) fm.dispatch({ type: "set_unsaved_prompt", prompt: null });
  };

  const closeDelete = () => {
    setDontAskAgain(false);
    fm.dispatch({ type: "set_delete_targets", targets: [] });
  };

  const handleConfirmDelete = () => {
    const persistPref = dontAskAgain;
    setDontAskAgain(false);
    fm.confirmDelete();
    if (persistPref) fm.stopAskingBeforeDelete();
  };

  return (
    <>
      <Modal
        open={promptsOpen && deleteTargets.length > 0}
        title={t("modal.file_manager.delete.title")}
        titleIcon="trash"
        contextTitle={deleteTarget?.name}
        onClose={closeDelete}
        panelClassName="max-w-md"
        rootClassName="z-[120]"
        footer={
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={closeDelete}>
              {t("action.cancel")}
            </Button>
            <Button variant="danger" size="sm" onClick={handleConfirmDelete}>
              {t("action.delete")}
            </Button>
          </div>
        }
      >
        {deleteTargets.length > 0 ? (
          <div className="flex flex-col gap-3">
            <p className="max-h-40 overflow-y-auto break-words text-sm leading-relaxed text-on-surface-variant">
              {deleteTargetsBody(deleteTargets, t)}
            </p>
            <p className="text-xs leading-relaxed text-on-surface-variant">
              {t("modal.file_manager.delete.disk_note")}
            </p>
            <label className="flex cursor-pointer items-center gap-2 text-sm text-on-surface-variant">
              <input
                type="checkbox"
                checked={dontAskAgain}
                onChange={(event) => setDontAskAgain(event.target.checked)}
                className="h-4 w-4 shrink-0 rounded border-outline-variant/50 bg-surface-container-high text-accent focus:ring-accent/40"
              />
              {t("modal.file_manager.delete.dont_ask_again")}
            </label>
          </div>
        ) : null}
      </Modal>

      <Modal
        open={promptsOpen && unsavedPrompt !== null}
        title={
          isImportInProgressPrompt
            ? t("modal.file_manager.import_in_progress.title")
            : t("modal.file_manager.unsaved.title")
        }
        titleIcon="file"
        onClose={cancelUnsavedPrompt}
        panelClassName="max-w-md"
        rootClassName="z-[120]"
        footer={
          isImportInProgressPrompt ? (
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="danger" size="sm" onClick={fm.cancelImportAndDismiss}>
                {t("modal.file_manager.import_in_progress.close_and_cancel")}
              </Button>
              <Button
                variant="primary"
                size="sm"
                onClick={() => fm.dispatch({ type: "set_unsaved_prompt", prompt: null })}
              >
                {t("modal.file_manager.import_in_progress.stay")}
              </Button>
            </div>
          ) : (
            <div className="flex flex-wrap justify-end gap-2">
              <Button
                variant="ghost"
                size="sm"
                disabled={fm.unsavedSaving}
                onClick={cancelUnsavedPrompt}
              >
                {t("action.cancel")}
              </Button>
              <Button
                variant="danger"
                size="sm"
                disabled={fm.unsavedSaving}
                onClick={fm.confirmUnsaved}
              >
                {isMultiFilePrompt
                  ? t("modal.file_manager.unsaved.discard_all")
                  : t("modal.file_manager.unsaved.discard")}
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={fm.unsavedSaving}
                onClick={fm.confirmSaveUnsaved}
              >
                {isMultiFilePrompt
                  ? t("modal.file_manager.unsaved.save_all")
                  : t("modal.file_manager.unsaved.save_and_close")}
              </Button>
            </div>
          )
        }
      >
        <p className="text-sm leading-relaxed text-on-surface-variant">
          {unsavedPrompt ? t(unsavedPromptBodyKey(unsavedPrompt)) : null}
        </p>
      </Modal>

      <UnclaimedFilesDialog fm={fm} open={promptsOpen} />

      <ImportBlockedModal
        {...fm.importBlocked}
        report={promptsOpen ? fm.importBlocked.report : null}
        rootClassName="z-[120]"
      />

      <Toast toast={fm.toast} onDismiss={fm.dismissToast} className="bottom-20 z-[130]" />
    </>
  );
}
