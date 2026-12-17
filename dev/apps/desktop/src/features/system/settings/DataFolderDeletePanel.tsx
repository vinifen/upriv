import { useId } from "react";
import { DELETE_MODE_I18N, formatDataFolderDeleteError } from "@upriv/shared";
import {
  useDataFolderDeleteForm,
  type DataFolderDeleteFormTarget,
  type StagedDataFolderDelete,
} from "@upriv/shared/react";
import { Icon } from "@/components/icons";
import { DeleteModeChoice, settingsControlClass } from "@/components/settings";
import { Button, SwitchRow } from "@/components/ui";
import { useTranslation } from "@/i18n";
import { desktopErrorI18nKey } from "@/lib/errorMessages";
import { useDataFolderService } from "@/platform/services";

interface DataFolderDeletePanelProps {
  target: DataFolderDeleteFormTarget;
  /** Existing staged delete for this choice when editing its options before Apply / Continue. */
  initial?: StagedDataFolderDelete | null;
  /** False while vault/row/export/queue activity blocks deleting the active data folder. */
  canDeleteInUse: boolean;
  /** True while a data folder export is running. */
  dataFolderExporting: boolean;
  /** True when the list draft already switches away from the active data folder. */
  selectionSwitching?: boolean;
  /** Stages the confirmed deletion on this choice until Apply / Continue runs the queue. */
  onStage: (staged: StagedDataFolderDelete) => void;
  onClose: () => void;
}

/**
 * Inline Delete data folder panel nested inside the choice's own radio card.
 * Probes the target folder read-only, shows warnings for newer files and
 * plain-text folders that stay readable, lets the user pick overwrite mode and
 * outside-backup deletion, and stages the deletion (or Continue) for Apply / Continue.
 */
export function DataFolderDeletePanel({
  target,
  initial = null,
  canDeleteInUse,
  dataFolderExporting,
  selectionSwitching = false,
  onStage,
  onClose,
}: DataFolderDeletePanelProps) {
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
    unfinished,
    recordedMode,
    phrase,
    holdKey,
    canSubmit,
    submit,
    formatPlainKept,
  } = useDataFolderDeleteForm({
    target,
    initial,
    dataFolder,
    t,
    idle: canDeleteInUse,
    requireIdle: false,
    dataFolderExporting,
    selectionSwitching,
    onStage,
  });
  const probeErrorText =
    probeError !== null
      ? (formatDataFolderDeleteError(probeError, t) ??
        t(desktopErrorI18nKey(probeError, "modal.data_folder_setup.error_io")))
      : null;

  return (
    <div className="mt-3 space-y-3 border-t border-outline-variant pt-3">
      <div className="flex items-center gap-2 text-on-surface">
        <Icon name="trash" size={15} className="shrink-0 text-on-error-container" aria-hidden />
        <h4 className="text-sm font-medium leading-snug">{t("modal.data_folder_delete.title")}</h4>
      </div>
      {probeErrorText ? (
        <>
          <p
            className="rounded-md bg-error-container/10 px-3 py-2 text-xs leading-relaxed text-on-error-container"
            role="alert"
          >
            {probeErrorText}
          </p>
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={onClose}>
              {t("action.cancel")}
            </Button>
            <Button variant="primary" size="sm" onClick={retryProbe}>
              {t("action.retry")}
            </Button>
          </div>
        </>
      ) : !probe ? (
        <>
          <div className="space-y-2.5" aria-busy="true" aria-label={t("modal.data_folder.loading")}>
            <div className="h-3.5 w-5/6 animate-pulse rounded bg-surface-container-highest" />
            <div className="h-3.5 w-2/3 animate-pulse rounded bg-surface-container-highest" />
            <div className="h-14 w-full animate-pulse rounded-xl bg-surface-container-highest" />
          </div>
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={onClose}>
              {t("action.cancel")}
            </Button>
            <Button variant="danger" size="sm" disabled>
              {t("modal.data_folder_delete.stage")}
            </Button>
          </div>
        </>
      ) : unfinished ? (
        <div className="space-y-3">
          <p className="text-xs leading-relaxed text-on-surface-variant">
            {t("modal.data_folder_delete.unfinished", {
              mode: t(DELETE_MODE_I18N[recordedMode].title),
            })}
          </p>
          {probe.inUse ? (
            <p className="text-xs leading-relaxed text-on-surface-variant">
              {t("modal.data_folder_delete.in_use_note")}
            </p>
          ) : null}
          {holdKey ? (
            <p
              className="rounded-md bg-error-container/10 px-3 py-2 text-xs leading-relaxed text-on-error-container"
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
          <div className="flex flex-wrap justify-end gap-2 pt-1">
            <Button variant="ghost" size="sm" onClick={onClose}>
              {t("action.cancel")}
            </Button>
            <Button variant="danger" size="sm" disabled={!canSubmit} onClick={submit}>
              {t("modal.data_folder_delete.stage_continue")}
            </Button>
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          <p className="text-xs leading-relaxed text-on-surface-variant">
            {t("modal.data_folder_delete.help")}
          </p>
          {probe.inUse ? (
            <p className="text-xs leading-relaxed text-on-surface-variant">
              {t("modal.data_folder_delete.in_use_note")}
            </p>
          ) : null}
          {holdKey ? (
            <p
              className="rounded-md bg-error-container/10 px-3 py-2 text-xs leading-relaxed text-on-error-container"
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
          <div className="space-y-1.5">
            <label htmlFor={confirmId} className="block text-xs text-on-surface-variant">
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
          <div className="flex flex-wrap justify-end gap-2 pt-1">
            <Button variant="ghost" size="sm" onClick={onClose}>
              {t("action.cancel")}
            </Button>
            <Button variant="danger" size="sm" disabled={!canSubmit} onClick={submit}>
              {t("modal.data_folder_delete.stage")}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
