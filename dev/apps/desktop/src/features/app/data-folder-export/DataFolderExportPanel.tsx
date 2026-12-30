import { BackupScopeOptions } from "@/components/BackupScopeOptions";
import { useId, useState } from "react";
import { ExportFolderField } from "@/components/ExportFolderField";
import { Icon } from "@/components/icons";
import { SettingsField, settingsControlClass } from "@/components/settings";
import { Button, JobProgressBar, JobStopButton, SwitchRow } from "@/components/ui";
import { useTranslation } from "@/i18n";
import { desktopErrorI18nKey } from "@/lib/errorMessages";
import {
  DATA_FOLDER_EXPORT_PROGRESS_COPY,
  DATA_FOLDER_ZIP_NAME_MAX_BYTES,
  dataFolderZipNameFromInput,
  dataFolderZipNameIssue,
  dataFolderZipNameIssueI18nKey,
  exportFolderIssue,
  type DataFolderExportTarget,
} from "@upriv/shared";
import type {
  DataFolderExportControls,
  DataFolderExportDestination,
} from "./dataFolderExportTypes";
import { dataFolderExportReady, startDataFolderExport } from "./startDataFolderExport";

interface DataFolderExportPanelProps {
  controls: DataFolderExportControls;
  destination: DataFolderExportDestination;
  /** The choice of the data folder list whose data folder this panel copies. */
  target: DataFolderExportTarget;
  /** Other work of the window runs (Apply, a data folder delete): Export waits. */
  blocked: boolean;
  onClose: () => void;
}

/**
 * Export, inside a data folder choice's card (its ⋯ menu): what the zip is
 * called, where it goes, and what it holds, then the running copy with Stop.
 * The list section closes it once the copy is written or stopped; a copy that
 * failed says why here, with what was typed.
 */
export function DataFolderExportPanel({
  controls,
  destination,
  target,
  blocked,
  onClose,
}: DataFolderExportPanelProps) {
  const { job, failure, onStop } = controls;
  const { t } = useTranslation();
  const nameId = useId();
  const running = job !== null && job.target.row === target.row;
  const [backupsBlocked, setBackupsBlocked] = useState(false);
  const ready = !backupsBlocked && !blocked && dataFolderExportReady(controls, destination, target);
  const nameIssue = dataFolderZipNameIssue(dataFolderZipNameFromInput(destination.zipName));
  const nameIssueKey = nameIssue ? dataFolderZipNameIssueI18nKey(nameIssue) : null;
  const failed = failure !== null && failure.target.row === target.row ? failure : null;
  const start = () => {
    if (ready) startDataFolderExport(controls, destination, target);
  };

  /** Enter in the name: on to the folder while it is missing, then Export. */
  const nameEntered = () => {
    if (nameIssue) return;
    if (exportFolderIssue(destination.folder.path) !== null) {
      destination.folder.fieldRef.current?.focus();
      return;
    }
    start();
  };

  return (
    <div className="mt-3 space-y-3 border-t border-outline-variant pt-3">
      <div className="flex items-center gap-2 text-on-surface">
        <Icon name="download" size={15} className="shrink-0 text-on-surface-variant" aria-hidden />
        <h4 className="text-sm font-medium leading-snug">{t("modal.data_folder_export.action")}</h4>
      </div>
      <p className="text-xs leading-relaxed text-on-surface-variant">
        {t("modal.data_folder_export.body")}
      </p>
      <p className="text-xs leading-relaxed text-on-surface-variant">
        {t(
          target.inUse
            ? "modal.data_folder_export.hold_note"
            : "modal.data_folder_export.hold_note_other",
        )}
      </p>
      {running ? (
        <div className="space-y-2">
          <JobProgressBar
            progress={job.progress}
            startedAt={job.startedAt}
            label={t("modal.data_folder_export.action")}
            copy={DATA_FOLDER_EXPORT_PROGRESS_COPY}
          />
          <p className="text-xs leading-relaxed text-on-surface-variant">
            {t("modal.data_folder_export.background_note")}
          </p>
          <div className="flex flex-wrap justify-end gap-2 pt-1">
            <JobStopButton
              size="sm"
              stoppingSince={job.stoppingSince}
              stoppable={job.progress?.stoppable ?? true}
              onStop={onStop}
              label={t("modal.data_folder_export.stop")}
              stoppingLabel={t("modal.data_folder_export.stopping")}
            />
          </div>
        </div>
      ) : (
        <>
          <SettingsField
            label={t("modal.data_folder_export.name_label")}
            hint={t("modal.data_folder_export.name_hint")}
            htmlFor={nameId}
          >
            <div className="flex items-center gap-2">
              <input
                id={nameId}
                type="text"
                value={destination.zipName}
                maxLength={DATA_FOLDER_ZIP_NAME_MAX_BYTES}
                aria-invalid={nameIssueKey ? true : undefined}
                onChange={(event) => destination.setZipName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== "Enter") return;
                  event.preventDefault();
                  nameEntered();
                }}
                className={[settingsControlClass, "font-mono"].join(" ")}
                autoComplete="off"
                spellCheck={false}
              />
              <span className="shrink-0 font-mono text-sm text-on-surface-variant">.zip</span>
            </div>
            {nameIssueKey ? (
              <p className="text-xs leading-relaxed text-on-error-container" role="alert">
                {t(nameIssueKey)}
              </p>
            ) : null}
          </SettingsField>
          <ExportFolderField folder={destination.folder} />
          <BackupScopeOptions
            onBlocked={setBackupsBlocked}
            target={target.row}
            whole
            scope={destination.includeBackups}
            onChange={destination.setIncludeBackups}
          />
          <SwitchRow
            checked={destination.includeLogs}
            onChange={destination.setIncludeLogs}
            label={t("modal.data_folder_export.include_logs")}
            hint={t("modal.data_folder_export.include_logs_help")}
          />
          {failed ? (
            <p className="text-sm text-on-error-container" role="alert">
              {t(desktopErrorI18nKey(failed.error, "toast.data_folder_export_failed"))}
            </p>
          ) : null}
          <div className="flex flex-wrap justify-end gap-2 pt-1">
            <Button variant="ghost" size="sm" onClick={onClose}>
              {t("action.cancel")}
            </Button>
            <Button variant="primary" size="sm" disabled={!ready} onClick={start}>
              {t("modal.data_folder_export.confirm")}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
