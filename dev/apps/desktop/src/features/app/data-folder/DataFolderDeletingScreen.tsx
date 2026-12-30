import { useEffect, useState } from "react";
import { DELETE_MODE_I18N, formatDataFolderDeleteError, jobStepCopy } from "@upriv/shared";
import { useDataFolderDelete } from "@upriv/shared/react";
import { DeleteNowModal } from "@/components/DeleteNowModal";
import { Icon } from "@/components/icons";
import { Button, JobProgressBar } from "@/components/ui";
import { useTranslation } from "@/i18n";
import { desktopErrorI18nKey } from "@/lib/errorMessages";

/**
 * Non-dismissible full-screen overlay covering the app while the active data
 * folder is being deleted, or showing its error until the user confirms OK.
 */
export function DataFolderDeletingScreen() {
  const { t } = useTranslation();
  const {
    running,
    waiting,
    failure,
    acknowledgingFailure,
    deleteNowOffered,
    deleteNow,
    acknowledgeFailure,
  } = useDataFolderDelete();
  const [confirmDeleteNow, setConfirmDeleteNow] = useState(false);

  const inUseRunning = running?.target.inUse ? running : null;
  const inUseQueued = waiting.find((item) => item.target.inUse) ?? null;
  const activeRun = inUseRunning ?? (inUseQueued ? running : null);
  const visible = inUseRunning !== null || inUseQueued !== null || failure !== null;

  useEffect(() => {
    if (!deleteNowOffered) setConfirmDeleteNow(false);
  }, [deleteNowOffered]);

  if (!visible) return null;

  const failureMessage =
    failure !== null
      ? (formatDataFolderDeleteError(failure.error, t) ??
        t(desktopErrorI18nKey(failure.error, "error.unexpected")))
      : null;

  return (
    <>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t("modal.data_folder_delete.title")}
        className="fixed inset-0 z-[210] flex items-center justify-center bg-[var(--modal-scrim)] p-6"
      >
        <div className="w-full max-w-md space-y-4 rounded-2xl bg-surface-container-high p-6 shadow-modal">
          <div className="flex items-center gap-2.5 text-on-surface">
            <Icon name="trash" size={20} className="shrink-0 text-on-error-container" />
            <h2 className="text-base font-semibold leading-snug">
              {t("modal.data_folder_delete.title")}
            </h2>
          </div>
          {inUseRunning || inUseQueued ? (
            <>
              <JobProgressBar
                progress={activeRun?.progress ?? null}
                startedAt={activeRun?.startedAt ?? null}
                label={t("modal.data_folder_delete.title")}
                copy={jobStepCopy(
                  activeRun?.progress ?? null,
                  DELETE_MODE_I18N[(activeRun ?? inUseQueued)!.mode].step,
                )}
              />
              <p className="text-sm leading-relaxed text-on-surface-variant">
                {t(
                  !inUseRunning || inUseRunning.startedAt === null
                    ? "modal.data_folder_delete.screen_queued"
                    : "modal.data_folder_delete.screen_body",
                )}
              </p>
              {inUseRunning && deleteNowOffered ? (
                <div className="flex justify-end pt-1">
                  <Button variant="danger" size="md" onClick={() => setConfirmDeleteNow(true)}>
                    {t("action.delete_now")}
                  </Button>
                </div>
              ) : null}
            </>
          ) : failureMessage ? (
            <>
              <p
                className="rounded-md bg-error-container/10 px-3 py-2 text-sm leading-relaxed text-on-error-container"
                role="alert"
              >
                {failureMessage}
              </p>
              <div className="flex justify-end pt-1">
                <Button
                  variant="primary"
                  size="md"
                  disabled={acknowledgingFailure}
                  onClick={() => void acknowledgeFailure()}
                >
                  {t("action.ok")}
                </Button>
              </div>
            </>
          ) : null}
        </div>
      </div>
      <DeleteNowModal
        open={confirmDeleteNow && deleteNowOffered}
        subject="data_folder"
        rootClassName="z-[225]"
        onCancel={() => setConfirmDeleteNow(false)}
        onConfirm={() => {
          setConfirmDeleteNow(false);
          deleteNow();
        }}
      />
    </>
  );
}
