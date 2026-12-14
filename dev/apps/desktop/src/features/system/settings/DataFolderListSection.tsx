import { useCallback, useEffect, useState } from "react";
import {
  DATA_FOLDER_LIST,
  DELETE_MODE_I18N,
  dataFolderStatusLine,
  dataFolderVolumeWarning,
  holdsTooNew,
  jobProgressLine,
  jobStepCopy,
  rowLabel,
  selectionHere,
  type AppDistribution,
  type DataFolderChoice,
  type FolderRow,
  type HereDevice,
  type Selection,
} from "@upriv/shared";
import {
  useDataFolderDelete,
  type DataFolderDeleteRunning,
  type DataFolderDeleteModalTarget,
  type DataFolderListDraft,
} from "@upriv/shared/react";
import { DeleteNowModal } from "@/components/DeleteNowModal";
import { FolderList, StatusLine } from "@/components/folder-list";
import { Icon } from "@/components/icons";
import { Button, ElapsedTime, type DropdownMenuItem } from "@/components/ui";
import { useTranslation, type I18nKey } from "@/i18n";
import { getAppVersion, getSessionAppVersion } from "@/lib/appVersion";
import { desktopErrorI18nKey } from "@/lib/errorMessages";
import { useTooNew, useDataFolderService } from "@/platform/services";
import { DataFolderDeleteModal } from "./DataFolderDeleteModal";

const DEFAULT_DESC_KEYS: Record<AppDistribution, I18nKey> = {
  portable: "folder_list.choice.default_desc_portable",
  installed: "folder_list.choice.default_desc_installed",
  dev: "folder_list.choice.default_desc_dev",
};

interface DataFolderListSectionProps {
  list: DataFolderListDraft;
  here: HereDevice | null;
  /** The data folder in use wears In use, and deleting its row asks first. Setup has none. */
  showInUse: boolean;
  /** The window's own work runs: nothing changes meanwhile. */
  disabled: boolean;
  /** True while Apply/Continue is actively submitting (disables delete actions too). */
  applyBusy?: boolean;
  /** True when rendered inside the Gate (no active data folder). */
  fromGate?: boolean;
  /** False while vault/row/export/queue work blocks deleting the active data folder. */
  canDeleteInUse?: boolean;
  /** True while Export a copy is running. */
  dataFolderExporting?: boolean;
  /** Another option of the window is chosen: no radio of the list shows checked. */
  noneChecked?: boolean;
  /**
   * A newer Upriv wrote the list: it reads as this device's Default alone,
   * nothing in it changes, and this line says why.
   */
  tooNewLine: string;
  /** Any edit of the list. */
  onEdit?: () => void;
  /** Called right when a delete starts (e.g. stops the Gate's search). */
  onStartDelete?: () => void;
  /** Called when an in-use delete starts so DataFolderModal closes immediately. */
  onStartInUseDelete?: () => void;
}

function RunningDeleteRowStatus({ running }: { running: DataFolderDeleteRunning }) {
  const { t } = useTranslation();
  if (running.startedAt === null) {
    return (
      <span className="mt-1 block text-xs text-on-surface-variant" role="status">
        {t("vault.status.queued")}
      </span>
    );
  }
  const line = jobProgressLine(
    running.progress,
    jobStepCopy(running.progress, DELETE_MODE_I18N[running.mode].step),
  );
  return (
    <span
      className="mt-1 flex flex-wrap items-baseline gap-x-2 text-xs text-on-surface-variant"
      role="status"
    >
      <span>{t(line.key, line.params)}</span>
      <ElapsedTime startedAt={running.startedAt} layout="inline" />
    </span>
  );
}

/**
 * The data folder list as Setup and the Data folder window show it: Default
 * above this device's rows, each with its status, the other devices, and the
 * step the selected folder still misses.
 */
export function DataFolderListSection({
  list,
  here,
  showInUse,
  disabled,
  applyBusy = false,
  fromGate = false,
  canDeleteInUse = true,
  dataFolderExporting = false,
  noneChecked = false,
  tooNewLine,
  onEdit,
  onStartDelete,
  onStartInUseDelete,
}: DataFolderListSectionProps) {
  const { t } = useTranslation();
  const dataFolder = useDataFolderService();
  const listTooNew = holdsTooNew(useTooNew(), "data_folder_list");
  const { running: deleteRunning, deleteNowOffered, deleteNow } = useDataFolderDelete();
  const [pickStart, setPickStart] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DataFolderDeleteModalTarget | null>(null);
  const [confirmDeleteNow, setConfirmDeleteNow] = useState(false);
  const [distribution, setDistribution] = useState<AppDistribution>(
    () => getSessionAppVersion()?.distribution ?? "portable",
  );
  const { view, loadError, gate } = list;

  useEffect(() => {
    if (!deleteNowOffered) setConfirmDeleteNow(false);
  }, [deleteNowOffered]);

  useEffect(() => {
    let current = true;
    void getAppVersion().then((info) => {
      if (current && info.distribution) setDistribution(info.distribution);
    });
    return () => {
      current = false;
    };
  }, []);

  useEffect(() => {
    let current = true;
    void dataFolder.suggestedPath().then(
      (path) => {
        if (current) setPickStart(path || null);
      },
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [dataFolder]);

  const pickFolder = useCallback(
    (start: string | null) =>
      dataFolder.pickFolder(start, t("modal.data_folder_setup.pick_folder_title")),
    [t, dataFolder],
  );

  if (loadError && !view) {
    return (
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <p
          className="rounded-md bg-error-container/10 px-3 py-2 text-xs leading-relaxed text-on-error-container"
          role="alert"
        >
          {t(desktopErrorI18nKey(loadError, "modal.data_folder_setup.error_io"))}
        </p>
        <Button
          type="button"
          variant="secondary"
          size="md"
          className="w-full shrink-0 sm:w-auto"
          onClick={list.reload}
        >
          {t("action.retry")}
        </Button>
      </div>
    );
  }
  if (!view) {
    return (
      <p className="text-xs leading-relaxed text-on-surface-variant" role="status">
        {t("modal.data_folder.loading")}
      </p>
    );
  }

  const hereId = here?.id ?? null;
  const savedHere = hereId ? list.saved[hereId] : undefined;
  const draftHere = hereId ? list.draft[hereId] : undefined;
  const inUse =
    showInUse && !view.explicit ? selectionHere(list.saved, hereId, DATA_FOLDER_LIST) : null;
  const selectedFolder =
    list.selection === "default"
      ? view.defaultFolder
      : typeof list.selection === "number"
        ? (draftHere?.rows.find((row) => row.number === list.selection)?.path ?? null)
        : null;
  const selectedStatus =
    list.selection === "default"
      ? list.defaultStatus
      : selectedFolder
        ? list.rowStatus(selectedFolder)
        : null;
  const volumeWarning = noneChecked ? null : dataFolderVolumeWarning(selectedStatus);
  const confirmDelete = (row: FolderRow) =>
    inUse === row.number ? t("modal.data_folder.delete_in_use") : null;
  const rowInUse = (row: FolderRow) => deleteRunning?.target.row === row.number;
  const choiceActions = (choice: Selection<DataFolderChoice>): DropdownMenuItem[] => {
    if (listTooNew || view.explicit !== null) return [];
    const rowNum = typeof choice === "number" ? choice : null;
    let status = list.defaultStatus;
    let label = t("folder_list.choice.default");
    let rowPath: string | null = null;
    if (rowNum !== null) {
      const savedRow = savedHere?.rows.find((row) => row.number === rowNum);
      const draftRow = draftHere?.rows.find((row) => row.number === rowNum);
      if (!savedRow || !draftRow || savedRow.path.trim() !== draftRow.path.trim()) return [];
      status = list.rowStatus(draftRow.path);
      label = rowLabel(draftRow, t);
      rowPath = draftRow.path;
    }
    const isDeletingThis = deleteRunning !== null && deleteRunning.target.row === rowNum;
    if (isDeletingThis) {
      if (!deleteNowOffered) return [];
      return [
        {
          id: "delete_data_folder_now",
          label: t("modal.data_folder_delete.action_now"),
          icon: <Icon name="trash" size={16} />,
          danger: true,
          onSelect: () => setConfirmDeleteNow(true),
        },
      ];
    }
    if (status?.state === "ok" && status.content === "deleting") {
      return [
        {
          id: "continue_delete_data_folder",
          label: t("modal.data_folder_delete.action_continue"),
          icon: <Icon name="trash" size={16} />,
          danger: true,
          disabled: applyBusy,
          onSelect: () => setDeleteTarget({ row: rowNum, rowPath, label, fromGate }),
        },
      ];
    }
    if (status?.state === "ok" && status.content === "valid") {
      return [
        {
          id: "delete_data_folder",
          label: t("modal.data_folder_delete.action"),
          icon: <Icon name="trash" size={16} />,
          danger: true,
          disabled: applyBusy,
          onSelect: () => setDeleteTarget({ row: rowNum, rowPath, label, fromGate }),
        },
      ];
    }
    return [];
  };
  const runningTargetLabel =
    deleteRunning === null
      ? undefined
      : deleteRunning.target.row === null
        ? t("folder_list.choice.default")
        : (() => {
            const row = draftHere?.rows.find((r) => r.number === deleteRunning.target.row);
            return row ? rowLabel(row, t) : undefined;
          })();
  // What the chosen folder still needs, inside its card under the status that
  // names the problem: Retry for a folder whose check failed or that holds a
  // `.upriv` Upriv does not recognize. A path the rules refuse says why on its
  // row, and checking it again changes nothing.
  const retryable = gate.problem !== undefined && gate.problem !== "folder_list.status.refused";
  const selectedFooter =
    noneChecked || !retryable ? null : (
      <Button
        type="button"
        variant="secondary"
        size="sm"
        disabled={disabled}
        onClick={list.retryStatuses}
      >
        {t("action.retry")}
      </Button>
    );

  return (
    <div className="space-y-3">
      {view.explicit ? (
        <p
          className="rounded-md bg-surface-container px-3 py-2 text-xs leading-relaxed text-on-surface"
          role="status"
        >
          {t("modal.data_folder_setup.env_override", { path: view.explicit })}
        </p>
      ) : null}
      <FolderList
        label={t("modal.data_folder.list_label")}
        policy={DATA_FOLDER_LIST}
        groups={list.draft}
        saved={list.saved}
        here={here}
        fixed={[
          {
            choice: "default",
            title: t("folder_list.choice.default"),
            description: t(DEFAULT_DESC_KEYS[distribution]),
            folder: view.defaultFolder,
            status:
              deleteRunning && deleteRunning.target.row === null ? (
                <RunningDeleteRowStatus running={deleteRunning} />
              ) : (
                <StatusLine line={dataFolderStatusLine(list.defaultStatus, t)} />
              ),
          },
        ]}
        fixedFolders={list.fixedHere}
        lockedHint={listTooNew ? tooNewLine : null}
        disabled={disabled}
        noneChecked={noneChecked}
        renderStatus={(path, row) =>
          deleteRunning && deleteRunning.target.row === row.number ? (
            <RunningDeleteRowStatus running={deleteRunning} />
          ) : (
            <StatusLine line={dataFolderStatusLine(list.rowStatus(path), t)} />
          )
        }
        selectionAttention={gate.attention}
        selectedFooter={selectedFooter}
        inUse={inUse}
        rowInUse={rowInUse}
        confirmDelete={confirmDelete}
        choiceActions={choiceActions}
        pickStart={pickStart}
        pickFolder={pickFolder}
        onChange={(groups) => {
          list.setDraft(groups);
          onEdit?.();
        }}
      />
      {volumeWarning ? (
        <p
          className="rounded-md bg-tertiary-container/15 px-3 py-2 text-xs leading-relaxed text-on-surface"
          role="note"
        >
          {t(volumeWarning)}
        </p>
      ) : null}
      <DataFolderDeleteModal
        target={deleteTarget}
        canDeleteInUse={canDeleteInUse}
        dataFolderExporting={dataFolderExporting}
        onStartDelete={onStartDelete}
        onStartInUse={onStartInUseDelete}
        onClose={() => setDeleteTarget(null)}
      />
      <DeleteNowModal
        open={confirmDeleteNow && deleteNowOffered}
        subject="data_folder"
        contextTitle={runningTargetLabel}
        rootClassName="z-[225]"
        onCancel={() => setConfirmDeleteNow(false)}
        onConfirm={() => {
          setConfirmDeleteNow(false);
          deleteNow();
        }}
      />
    </div>
  );
}
