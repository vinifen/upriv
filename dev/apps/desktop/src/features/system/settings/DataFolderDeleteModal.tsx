import { useId } from "react";
import { DELETE_MODE_I18N, formatDataFolderDeleteError, jobStepCopy } from "@upriv/shared";
import { useDataFolderDeleteForm, type DataFolderDeleteModalTarget } from "@upriv/shared/react";
import { DeleteModeChoice, settingsControlClass } from "@/components/settings";
import { Button, JobProgressBar, Modal, SwitchRow } from "@/components/ui";
import { useTranslation } from "@/i18n";
import { desktopErrorI18nKey } from "@/lib/errorMessages";
import { useDataFolderService } from "@/platform/services";

interface DataFolderDeleteModalProps {
  target: DataFolderDeleteModalTarget | null;
  /** False while vault/row/export/queue activity blocks deleting the active data folder. */
  canDeleteInUse: boolean;
  /** True while Export a copy is running. */
  dataFolderExporting: boolean;
  /** Called right when a delete starts (e.g. stops the Gate's search). */
  onStartDelete?: () => void;
  /** Called when an in-use delete starts so DataFolderModal closes immediately. */
  onStartInUse?: () => void;
  onClose: () => void;
}

/**
 * Delete data folder window, opened over Data folder or the Gate's list.
 * Probes the target folder read-only, shows warnings for newer files and
 * plain-text folders that stay readable, lets the user pick overwrite mode and
 * outside-backup deletion, and runs Continue when `.upriv/deleting.json` exists.
 */
export function DataFolderDeleteModal({ target, ...props }: DataFolderDeleteModalProps) {
  if (!target) return null;
  return (
    <DataFolderDeleteWindow
      key={target.row === null ? "default" : `row:${target.row}`}
      target={target}
      {...props}
    />
  );
}

function DataFolderDeleteWindow({
  target,
  canDeleteInUse,
  dataFolderExporting,
  onStartDelete,
  onStartInUse,
  onClose,
}: Omit<DataFolderDeleteModalProps, "target"> & { target: DataFolderDeleteModalTarget }) {
  const { t } = useTranslation();
  const dataFolder = useDataFolderService();
  const confirmId = useId();
  const {
    probe,
    probeError,
    retryProbe,
    mode,
    setMode,
    removeOutsideBackups,
    setRemoveOutsideBackups,
    confirm,
    setConfirm,
    thisRunning,
    deleteNowOffered,
    unfinished,
    recordedMode,
    phrase,
    holdKey,
    canSubmit,
    submit,
    formatPlainKept,
  } = useDataFolderDeleteForm({
    target,
    dataFolder,
    t,
    idle: canDeleteInUse,
    requireIdle: false,
    dataFolderExporting,
    onStartDelete,
    onStartInUse,
    onClose,
  });
  const probeErrorText =
    probeError !== null
      ? (formatDataFolderDeleteError(probeError, t) ??
        t(desktopErrorI18nKey(probeError, "modal.data_folder_setup.error_io")))
      : null;

  const footer = thisRunning ? undefined : probeError !== null ? (
    <div className="flex flex-wrap justify-end gap-2">
      <Button variant="ghost" size="md" onClick={onClose}>
        {t("action.cancel")}
      </Button>
      <Button variant="primary" size="md" onClick={retryProbe}>
        {t("action.retry")}
      </Button>
    </div>
  ) : (
    <div className="flex flex-wrap justify-end gap-2">
      <Button variant="ghost" size="md" onClick={onClose}>
        {t("action.cancel")}
      </Button>
      <Button variant="danger" size="md" disabled={!canSubmit} onClick={submit}>
        {t(unfinished ? "action.continue_delete" : "modal.data_folder_delete.submit")}
      </Button>
    </div>
  );

  return (
    <Modal
      open
      title={t("modal.data_folder_delete.title")}
      titleIcon="trash"
      contextTitle={target.label}
      onClose={onClose}
      panelClassName="max-w-lg"
      rootClassName="z-[215]"
      footer={footer}
    >
      {thisRunning ? (
        <div className="space-y-2">
          <JobProgressBar
            progress={thisRunning.progress}
            startedAt={thisRunning.startedAt}
            label={t("modal.data_folder_delete.title")}
            copy={jobStepCopy(thisRunning.progress, DELETE_MODE_I18N[thisRunning.mode].step)}
          />
          <p className="text-xs leading-relaxed text-on-surface-variant">
            {t("modal.data_folder_delete.running")}
          </p>
          {deleteNowOffered ? (
            <p className="text-xs leading-relaxed text-on-surface-variant">
              {t("modal.data_folder_delete.running_delete_now")}
            </p>
          ) : null}
        </div>
      ) : probeErrorText ? (
        <p
          className="rounded-md bg-error-container/10 px-3 py-2 text-sm text-on-error-container"
          role="alert"
        >
          {probeErrorText}
        </p>
      ) : !probe ? (
        <div className="space-y-3" aria-busy="true" aria-label={t("modal.data_folder.loading")}>
          <div className="h-4 w-5/6 animate-pulse rounded bg-surface-container-highest" />
          <div className="h-4 w-2/3 animate-pulse rounded bg-surface-container-highest" />
          <div className="h-16 w-full animate-pulse rounded-xl bg-surface-container-highest" />
          <div className="h-16 w-full animate-pulse rounded-xl bg-surface-container-highest" />
        </div>
      ) : unfinished ? (
        <div className="space-y-4">
          <p className="text-sm leading-relaxed text-on-surface-variant">
            {t("modal.data_folder_delete.unfinished", {
              mode: t(DELETE_MODE_I18N[recordedMode].title),
            })}
          </p>
          {probe.inUse ? (
            <p className="text-sm leading-relaxed text-on-surface-variant">
              {t("modal.data_folder_delete.in_use_note")}
            </p>
          ) : null}
          {holdKey ? (
            <p
              className="rounded-md bg-error-container/10 px-3 py-2 text-sm text-on-error-container"
              role="status"
            >
              {t(holdKey)}
            </p>
          ) : null}
          <DeleteModeChoice
            value={recordedMode}
            onChange={() => {}}
            describes="data_folder_delete"
            disabled
          />
          {probe.recordedOutsideBackups || probe.hasOutsideBackups ? (
            <SwitchRow
              checked={probe.recordedOutsideBackups}
              disabled
              onChange={() => {}}
              label={t("modal.data_folder_delete.outside_backups")}
              hint={t("modal.data_folder_delete.outside_backups_help")}
            />
          ) : null}
        </div>
      ) : (
        <div className="space-y-4">
          <p className="text-sm leading-relaxed text-on-surface-variant">
            {t("modal.data_folder_delete.help")}
          </p>
          {probe.inUse ? (
            <p className="text-sm leading-relaxed text-on-surface-variant">
              {t("modal.data_folder_delete.in_use_note")}
            </p>
          ) : null}
          {holdKey ? (
            <p
              className="rounded-md bg-error-container/10 px-3 py-2 text-sm text-on-error-container"
              role="status"
            >
              {t(holdKey)}
            </p>
          ) : null}
          {probe.tooNew ? (
            <p
              className="rounded-md bg-tertiary-container/15 px-3 py-2 text-xs leading-relaxed text-on-surface"
              role="alert"
            >
              {t("modal.data_folder_delete.too_new")}
            </p>
          ) : null}
          {probe.plainKept.length > 0 ? (
            <div
              className="space-y-2 rounded-md bg-error-container/10 px-3 py-2.5 text-xs leading-relaxed text-on-error-container"
              role="alert"
            >
              <p>{t("modal.data_folder_delete.plain_kept")}</p>
              <ul className="list-disc space-y-1 pl-5">
                {probe.plainKept.map((item, index) => (
                  <li key={`${item.vault}:${item.reason}:${index}`}>
                    {formatPlainKept(item, probe)}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          <DeleteModeChoice
            value={mode}
            onChange={setMode}
            describes="data_folder_delete"
            disabled={holdKey !== null}
          />
          <SwitchRow
            checked={probe.hasOutsideBackups && removeOutsideBackups}
            disabled={holdKey !== null || !probe.hasOutsideBackups}
            onChange={setRemoveOutsideBackups}
            label={t("modal.data_folder_delete.outside_backups")}
            hint={t(
              probe.hasOutsideBackups
                ? "modal.data_folder_delete.outside_backups_help"
                : "modal.data_folder_delete.outside_backups_none",
            )}
          />
          <div className="space-y-2">
            <label htmlFor={confirmId} className="block text-sm text-on-surface-variant">
              {t("modal.data_folder_delete.confirm", { phrase })}
            </label>
            <p className="font-mono text-xs text-on-surface-variant/80">{phrase}</p>
            <input
              id={confirmId}
              type="text"
              value={confirm}
              onChange={(event) => setConfirm(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") submit();
              }}
              autoComplete="off"
              spellCheck={false}
              disabled={holdKey !== null}
              className={settingsControlClass}
            />
          </div>
        </div>
      )}
    </Modal>
  );
}
