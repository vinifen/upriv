import { useEffect, useState } from "react";
import { ImportBlockedModal } from "@/components/ImportBlockedModal";
import { Button, Modal, Toast } from "@/components/ui";
import { useTranslation } from "@/i18n";
import {
  DELETE_MODE_I18N,
  deleteTargetsBody,
  fileBaseName,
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
      {promptsOpen && fm.links?.url ? (
        <Modal
          open
          title={t("modal.file_manager.link.title")}
          onClose={fm.links.cancel}
          panelClassName="max-w-md"
          rootClassName="z-[120]"
          footer={
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="ghost" size="sm" onClick={fm.links.cancel}>
                {t("action.cancel")}
              </Button>
              <Button variant="primary" size="sm" onClick={fm.links.confirm}>
                {t("modal.file_manager.link.open")}
              </Button>
            </div>
          }
        >
          <div className="space-y-3">
            <p dir="ltr" className="max-h-40 overflow-y-auto break-all font-mono text-sm">
              {fm.links.url}
            </p>
            <ul className="list-disc space-y-1.5 break-words pl-5 text-sm leading-relaxed text-on-surface-variant">
              {fm.links.warnings.map(({ reason, params }) => (
                <li key={reason}>{t(`modal.file_manager.link.reason.${reason}`, params)}</li>
              ))}
            </ul>
            <p className="text-sm text-on-surface-variant">{t("modal.file_manager.link.body")}</p>
            <label className="flex cursor-pointer items-center gap-2 text-sm text-on-surface-variant">
              <input
                type="checkbox"
                checked={fm.links.skip}
                onChange={(event) => fm.links.setSkip(event.target.checked)}
                className="h-4 w-4 shrink-0 rounded border-outline-variant/50 bg-surface-container-high text-accent focus:ring-accent/40"
              />
              {t("modal.file_manager.link.skip")}
            </label>
          </div>
        </Modal>
      ) : null}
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
              {t("modal.delete_mode.in_use", { mode: t(DELETE_MODE_I18N[fm.overwrite].title) })}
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

      <Modal
        open={promptsOpen && fm.changedFile.path !== null}
        title={t("modal.file_manager.changed.title")}
        titleIcon="file"
        onClose={() => fm.changedFile.answer("cancel")}
        panelClassName="max-w-md"
        rootClassName="z-[125]"
        footer={
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => fm.changedFile.answer("cancel")}>
              {t("action.cancel")}
            </Button>
            <Button variant="danger" size="sm" onClick={() => fm.changedFile.answer("use_file")}>
              {t("modal.file_manager.changed.use_file")}
            </Button>
            <Button variant="primary" size="sm" onClick={() => fm.changedFile.answer("save_draft")}>
              {t("modal.file_manager.changed.save_draft")}
            </Button>
          </div>
        }
      >
        <p className="break-words text-sm leading-relaxed text-on-surface-variant">
          {fm.changedFile.path
            ? t("modal.file_manager.changed.body", { name: fileBaseName(fm.changedFile.path) })
            : null}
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
