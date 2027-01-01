import { useCallback, useEffect, useRef, useState } from "react";
import {
  DATA_FOLDER_LIST,
  DELETE_MODE_I18N,
  choiceLabel,
  dataFolderStatusLine,
  dataFolderVolumeWarning,
  holdsTooNew,
  jobStepCopy,
  type AppDistribution,
  type Choice,
  type DataFolderChoice,
  type DataFolderPrimaryAction,
  type FolderRow,
  type HereDevice,
} from "@upriv/shared";
import {
  opensStagedDelete,
  useDataFolderDelete,
  type DataFolderListDraft,
  type StagedDataFolderDelete,
} from "@upriv/shared/react";
import { DeleteNowModal } from "@/components/DeleteNowModal";
import {
  DataFolderExportPanel,
  type DataFolderExportControls,
  type DataFolderExportDestination,
} from "@/features/app/data-folder-export";
import { FolderList, ListBadge, StatusLine } from "@/components/folder-list";
import { Icon } from "@/components/icons";
import {
  Button,
  JobProgressBar,
  Skeleton,
  SkeletonBar,
  SkeletonCard,
  type DropdownMenuItem,
} from "@/components/ui";
import { useTranslation, type I18nKey } from "@/i18n";
import { getAppVersion, getSessionAppVersion } from "@/lib/appVersion";
import { desktopErrorI18nKey } from "@/lib/errorMessages";
import { useTooNew, useDataFolderService } from "@/platform/services";
import { DataFolderDeletePanel } from "./DataFolderDeletePanel";

const DEFAULT_DESC_KEYS: Record<AppDistribution, I18nKey> = {
  portable: "folder_list.choice.default_desc_portable",
  installed: "folder_list.choice.default_desc_installed",
  dev: "folder_list.choice.default_desc_dev",
};

interface DataFolderListSectionProps {
  list: DataFolderListDraft;
  here: HereDevice | null;
  /** The data folder in use wears In use, and removing its row asks first. Setup has none. */
  showInUse: boolean;
  /** The window's own work runs: nothing changes meanwhile. */
  disabled: boolean;
  /** True while Apply/Continue is actively submitting (disables delete actions too). */
  applyBusy?: boolean;
  /** True when rendered inside the Gate (no active data folder). */
  fromGate?: boolean;
  /** Footer button action name ("apply" in Data folder, "continue" in Setup). */
  primaryAction: DataFolderPrimaryAction;
  /** False while vault/row/export/queue work blocks deleting the active data folder. */
  canDeleteInUse?: boolean;
  /**
   * Export data folder, with where its zip goes: each choice holding a data
   * folder offers Export in its menu. Only the Data folder window passes it.
   */
  onExportPanelChange?: (open: boolean) => void;
  exportControls?: DataFolderExportControls;
  exportDestination?: DataFolderExportDestination;
  /** Staged data folder deletes awaiting Apply / Continue in the window footer. */
  stagedDeletes: readonly StagedDataFolderDelete[];
  onStageDelete: (staged: StagedDataFolderDelete) => void;
  onUnstageDelete: (row: number | null) => void;
  /**
   * A newer Upriv wrote the list: it reads as this device's Default alone,
   * nothing in it changes, and this line says why.
   */
  tooNewLine: string;
  /** Any edit of the list. */
  onEdit?: () => void;
}

/** A panel open inside a choice's card: its delete, or its export. One at a time. */
interface ChoicePanel {
  kind: "delete" | "export";
  choice: Choice<DataFolderChoice>;
}

/** The choice whose data folder an export copies, while it runs. */
function exportJobChoice(
  controls: DataFolderExportControls | undefined,
): Choice<DataFolderChoice> | null {
  const job = controls?.job;
  return job ? (job.target.row ?? "default") : null;
}

/**
 * The data folder list as Setup and the Data folder window show it: this
 * device's choices in their order, each with its status, inline delete
 * staging, sequential delete queue progress, Select and Export in
 * each data folder's menu (the Data folder window), other devices, and the
 * step the first folder still misses.
 */
export function DataFolderListSection({
  list,
  here,
  showInUse,
  disabled,
  applyBusy = false,
  fromGate = false,
  primaryAction,
  canDeleteInUse = true,
  onExportPanelChange,
  exportControls,
  exportDestination,
  stagedDeletes,
  onStageDelete,
  onUnstageDelete,
  tooNewLine,
  onEdit,
}: DataFolderListSectionProps) {
  const { t } = useTranslation();
  const dataFolder = useDataFolderService();
  const listTooNew = holdsTooNew(useTooNew(), "data_folder_list");
  const {
    running: deleteRunning,
    waiting: deleteWaiting,
    deleteNowOffered,
    deleteNow,
    cancelQueued,
  } = useDataFolderDelete();
  const [pickStart, setPickStart] = useState<string | null>(null);
  const runningExportChoice = exportJobChoice(exportControls);
  const dataFolderExporting = runningExportChoice !== null;
  // A running export keeps its panel open in its card, also when the window opens again.
  const [openPanel, setOpenPanel] = useState<ChoicePanel | null>(() =>
    runningExportChoice === null ? null : { kind: "export", choice: runningExportChoice },
  );
  const deleteSeqRef = useRef(0);
  const deleteSeqByChoiceRef = useRef(new Map<Choice<DataFolderChoice>, number>());
  const [confirmDeleteNow, setConfirmDeleteNow] = useState(false);
  const [distribution, setDistribution] = useState<AppDistribution>(
    () => getSessionAppVersion()?.distribution ?? "portable",
  );
  const { view, loadError, gate } = list;
  const hereId = here?.id ?? null;
  const savedHere = hereId ? list.saved[hereId] : undefined;
  const draftHere = hereId ? list.draft[hereId] : undefined;
  /** A row as it is saved: its number names it in core. */
  const savedChoice = (choice: Choice<DataFolderChoice>) => {
    if (choice === "default") return true;
    const savedRow = savedHere?.rows.find((row) => row.number === choice);
    const draftRow = draftHere?.rows.find((row) => row.number === choice);
    return Boolean(savedRow && draftRow && savedRow.path.trim() === draftRow.path.trim());
  };
  const exportOpen = openPanel?.kind === "export";
  useEffect(() => {
    onExportPanelChange?.(exportOpen);
    return () => onExportPanelChange?.(false);
  }, [exportOpen, onExportPanelChange]);

  const openPanelValid =
    openPanel === null ||
    (!listTooNew &&
      view?.explicit === null &&
      (openPanel.kind === "export" || (!applyBusy && !dataFolderExporting)) &&
      savedChoice(openPanel.choice));

  useEffect(() => {
    if (!deleteNowOffered) setConfirmDeleteNow(false);
  }, [deleteNowOffered]);

  useEffect(() => {
    if (!openPanelValid) setOpenPanel(null);
  }, [openPanelValid]);

  // What each card showed last, so a closing card keeps its panel while it folds.
  const panelKindRef = useRef(new Map<Choice<DataFolderChoice>, ChoicePanel["kind"]>());
  useEffect(() => {
    if (openPanel) panelKindRef.current.set(openPanel.choice, openPanel.kind);
  }, [openPanel]);

  // A copy opens its card's panel while it runs, and closes it once written or
  // stopped. A failed one keeps it open with the reason.
  const exportFailed = exportControls?.failure != null;
  const exportedChoiceRef = useRef(runningExportChoice);
  useEffect(() => {
    if (runningExportChoice !== null) {
      setOpenPanel({ kind: "export", choice: runningExportChoice });
    } else if (exportedChoiceRef.current !== null && !exportFailed) {
      setOpenPanel(null);
    }
    exportedChoiceRef.current = runningExportChoice;
  }, [exportFailed, runningExportChoice]);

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
      // Add folder, and the one choice every list has.
      <Skeleton label={t("modal.data_folder.loading")} className="block space-y-2.5">
        <span className="flex h-8 items-center justify-end">
          <SkeletonBar className="w-24" />
        </span>
        <SkeletonCard className="h-[6.25rem]" />
      </Skeleton>
    );
  }

  const inUse = showInUse ? list.inUse : null;
  const statusOf = (choice: Choice<DataFolderChoice>) => {
    if (choice === "default") return list.defaultStatus;
    const path = draftHere?.rows.find((row) => row.number === choice)?.path;
    return path ? list.rowStatus(path) : null;
  };
  const volumeWarning = dataFolderVolumeWarning(statusOf(list.first));
  const anyInUseStaged = stagedDeletes.some((item) => item.target.inUse);

  const rowOf = (choice: Choice<DataFolderChoice>): number | null =>
    typeof choice === "number" ? choice : null;
  const stagedFor = (choice: Choice<DataFolderChoice>): StagedDataFolderDelete | null => {
    const rowNum = rowOf(choice);
    return stagedDeletes.find((item) => item.target.row === rowNum) ?? null;
  };
  const queuedFor = (choice: Choice<DataFolderChoice>) => {
    const rowNum = rowOf(choice);
    return deleteWaiting.find((item) => item.target.row === rowNum) ?? null;
  };
  const isDeletingChoice = (choice: Choice<DataFolderChoice>) =>
    deleteRunning !== null && deleteRunning.target.row === rowOf(choice);

  const confirmRemove = (row: FolderRow) =>
    inUse === row.number ? t("modal.data_folder.remove_in_use") : null;
  const rowInUse = (row: FolderRow) =>
    deleteRunning?.target.row === row.number ||
    deleteWaiting.some((item) => item.target.row === row.number);
  const rowEditBlocked = (row: FolderRow) =>
    stagedDeletes.some((item) => item.target.row === row.number)
      ? t("folder_list.row.staged_delete")
      : null;

  const choiceBlocked = (choice: Choice<DataFolderChoice>): string | null => {
    if (isDeletingChoice(choice) || queuedFor(choice) !== null) {
      return t("modal.data_folder.waits_delete");
    }
    const staged = stagedFor(choice);
    if (staged && !staged.target.inUse) return t("folder_list.row.staged_delete");
    if (anyInUseStaged && inUse !== choice) return t("modal.data_folder.in_use_staged");
    return null;
  };

  const choiceBadge = (choice: Choice<DataFolderChoice>) =>
    stagedFor(choice) ? <ListBadge kind="deleting" /> : null;

  const panelOpen = (kind: ChoicePanel["kind"], choice: Choice<DataFolderChoice>) =>
    openPanel?.kind === kind && openPanel.choice === choice;
  const closePanel = (choice: Choice<DataFolderChoice>) =>
    setOpenPanel((current) => (current?.choice === choice ? null : current));

  const toggleDeleteChoice = (choice: Choice<DataFolderChoice>) => {
    if (panelOpen("delete", choice)) {
      setOpenPanel(null);
      return;
    }
    onEdit?.();
    deleteSeqRef.current += 1;
    deleteSeqByChoiceRef.current.set(choice, deleteSeqRef.current);
    setOpenPanel({ kind: "delete", choice });
  };

  const toggleExportChoice = (choice: Choice<DataFolderChoice>) => {
    setOpenPanel(panelOpen("export", choice) ? null : { kind: "export", choice });
  };

  const session = {
    ...list.session,
    choose: (choice: Choice<DataFolderChoice>) => {
      onEdit?.();
      list.session.choose(choice);
    },
    release: () => {
      onEdit?.();
      list.session.release();
    },
  };
  const deleteQueueBusy = deleteRunning !== null || deleteWaiting.length > 0;
  const exportAction = (choice: Choice<DataFolderChoice>): DropdownMenuItem[] =>
    exportControls
      ? [
          {
            id: "export_data_folder",
            label: t("modal.data_folder_export.action"),
            icon: <Icon name="download" size={16} />,
            disabled:
              applyBusy ||
              deleteQueueBusy ||
              dataFolderExporting ||
              (choice === inUse && !exportControls.canStart),
            checked: panelOpen("export", choice),
            onSelect: () => toggleExportChoice(choice),
          },
        ]
      : [];

  /** Why Upriv cannot open a choice this time; `null` when it can, or can make a data folder there. */
  const chooseBlocked = (choice: Choice<DataFolderChoice>): string | null => {
    if (view.explicit !== null) {
      return t("modal.data_folder_setup.env_override", { path: view.explicit });
    }
    if (deleteQueueBusy) return t("modal.data_folder.waits_delete");
    if (stagedFor(choice)) return t("folder_list.row.staged_delete");
    const { tone, text } = dataFolderStatusLine(statusOf(choice), t);
    return tone === "ok" ? null : text;
  };

  const choiceActions = (choice: Choice<DataFolderChoice>): DropdownMenuItem[] => {
    if (listTooNew || view.explicit !== null) return [];
    if (!savedChoice(choice)) return [];
    const rowNum = rowOf(choice);
    const status = statusOf(choice);
    if (isDeletingChoice(choice)) {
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
    const queued = queuedFor(choice);
    if (queued) {
      return [
        {
          id: "cancel_delete_data_folder",
          label: t("action.cancel"),
          icon: <Icon name="close" size={16} />,
          onSelect: () => cancelQueued(queued.id),
        },
      ];
    }
    const staged = stagedFor(choice);
    if (staged) {
      return [
        {
          id: "edit_delete_data_folder",
          label: t("modal.data_folder_delete.action_edit"),
          icon: <Icon name="pencil" size={16} />,
          disabled: applyBusy,
          checked: panelOpen("delete", choice),
          onSelect: () => toggleDeleteChoice(choice),
        },
        {
          id: "undo_delete_data_folder",
          label: t("modal.data_folder_delete.action_undo"),
          icon: <Icon name="close" size={16} />,
          disabled: applyBusy,
          onSelect: () => {
            if (panelOpen("delete", choice)) setOpenPanel(null);
            onUnstageDelete(rowNum);
          },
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
          disabled: applyBusy || dataFolderExporting,
          checked: panelOpen("delete", choice),
          onSelect: () => toggleDeleteChoice(choice),
        },
      ];
    }
    if (status?.state === "ok" && status.content === "valid") {
      return [
        ...exportAction(choice),
        {
          id: "delete_data_folder",
          label: t("modal.data_folder_delete.action"),
          icon: <Icon name="trash" size={16} />,
          danger: true,
          more: true,
          disabled: applyBusy || dataFolderExporting,
          checked: panelOpen("delete", choice),
          onSelect: () => toggleDeleteChoice(choice),
        },
      ];
    }
    return [];
  };

  const choiceFooter = (choice: Choice<DataFolderChoice>) => {
    if (isDeletingChoice(choice) && deleteRunning && !deleteRunning.target.inUse) {
      return (
        <div className="space-y-2 border-t border-outline-variant pt-3">
          <JobProgressBar
            progress={deleteRunning.progress}
            startedAt={deleteRunning.startedAt}
            label={t("modal.data_folder_delete.title")}
            copy={jobStepCopy(deleteRunning.progress, DELETE_MODE_I18N[deleteRunning.mode].step)}
          />
          <p className="text-xs leading-relaxed text-on-surface-variant">
            {t("modal.data_folder_delete.running")}
          </p>
          {deleteNowOffered ? (
            <div className="flex justify-end">
              <Button variant="danger" size="sm" onClick={() => setConfirmDeleteNow(true)}>
                {t("action.delete_now")}
              </Button>
            </div>
          ) : null}
        </div>
      );
    }
    const queued = queuedFor(choice);
    if (queued && !queued.target.inUse) {
      return (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-outline-variant pt-2.5">
          <span className="text-xs text-on-surface-variant" role="status">
            {t("vault.status.queued")}
          </span>
          <Button variant="ghost" size="sm" onClick={() => cancelQueued(queued.id)}>
            {t("action.cancel")}
          </Button>
        </div>
      );
    }
    const staged = stagedFor(choice);
    if (staged && !panelOpen("delete", choice)) {
      return (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-outline-variant pt-2.5">
          <span
            className="min-w-0 flex-1 text-xs leading-relaxed text-on-error-container"
            role="status"
          >
            {t(
              primaryAction === "apply"
                ? "modal.data_folder_delete.staged_apply"
                : "modal.data_folder_delete.staged_continue",
              { mode: t(DELETE_MODE_I18N[staged.mode].title) },
            )}
          </span>
          <Button
            variant="ghost"
            size="sm"
            disabled={applyBusy}
            onClick={() => onUnstageDelete(rowOf(choice))}
          >
            {t("folder_list.action.undo_remove")}
          </Button>
        </div>
      );
    }
    return null;
  };

  const renderChoicePanel = (choice: Choice<DataFolderChoice>) => {
    if (listTooNew || view.explicit !== null || !savedChoice(choice)) return null;
    const kind = openPanel?.choice === choice ? openPanel.kind : panelKindRef.current.get(choice);
    if (kind === undefined) return null;
    const rowNum = rowOf(choice);
    if (kind === "export") {
      if (!exportControls || !exportDestination) return null;
      return (
        <DataFolderExportPanel
          controls={exportControls}
          destination={exportDestination}
          target={{ row: rowNum, inUse: choice === inUse }}
          blocked={applyBusy || deleteQueueBusy}
          onClose={() => closePanel(choice)}
        />
      );
    }
    const rowPath =
      rowNum === null ? null : (draftHere?.rows.find((row) => row.number === rowNum)?.path ?? null);
    const seq = deleteSeqByChoiceRef.current.get(choice) ?? 0;
    return (
      <DataFolderDeletePanel
        key={seq}
        target={{ row: rowNum, rowPath, fromGate }}
        initial={stagedFor(choice)}
        canDeleteInUse={canDeleteInUse}
        dataFolderExporting={dataFolderExporting}
        listSwitching={list.dirty && list.switching}
        onStage={(staged) => {
          onStageDelete(staged);
          setOpenPanel(null);
        }}
        onClose={() => closePanel(choice)}
      />
    );
  };

  const runningTargetLabel =
    deleteRunning === null
      ? undefined
      : choiceLabel(deleteRunning.target.row ?? "default", list.shownHere, t);
  // What the first folder still needs, inside its card under the status that
  // names the problem: Check again for a folder whose check failed or that
  // holds a `.upriv` Upriv does not recognize. A path the rules refuse says why
  // on its row, and checking it again changes nothing. Setup deletes before it
  // opens one, so only Apply waits for a folder marked for deletion.
  const opensStaged = primaryAction === "apply" && opensStagedDelete(list, stagedDeletes);
  const firstCheckAgain =
    !opensStaged && gate.problem !== undefined && gate.problem !== "folder_list.status.refused";
  const firstFooter = opensStaged ? (
    <p className="text-xs leading-relaxed text-on-error-container" role="alert">
      {t("modal.data_folder.staged_first")}
    </p>
  ) : null;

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
              isDeletingChoice("default") || queuedFor("default") !== null ? null : (
                <StatusLine line={dataFolderStatusLine(list.defaultStatus, t)} />
              ),
          },
        ]}
        fixedFolders={list.fixedHere}
        landsAt={list.landsAt}
        lockedHint={listTooNew ? tooNewLine : null}
        disabled={disabled}
        renderStatus={(path, row) =>
          rowInUse(row) ? null : <StatusLine line={dataFolderStatusLine(list.rowStatus(path), t)} />
        }
        rowState={(row) => (rowInUse(row) ? null : (list.rowStatus(row.path)?.state ?? null))}
        nameOf={list.nameOf}
        onCheckAgain={list.checkAgain}
        firstAttention={gate.attention || opensStaged}
        firstCheckAgain={firstCheckAgain}
        firstFooter={firstFooter}
        session={session}
        chooseBlocked={chooseBlocked}
        used={inUse}
        leads={list.leads}
        rowInUse={rowInUse}
        rowEditBlocked={rowEditBlocked}
        confirmRemove={confirmRemove}
        choiceBlocked={choiceBlocked}
        choiceBadge={choiceBadge}
        choiceFooter={choiceFooter}
        choiceActions={choiceActions}
        openChoicePanel={openPanel?.choice ?? null}
        renderChoicePanel={renderChoicePanel}
        onRowPanelOpen={() => setOpenPanel(null)}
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
