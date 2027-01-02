import { useCallback, useEffect, useRef, useState } from "react";
import { StyleSheet, View } from "react-native";
import {
  DATA_FOLDER_LIST,
  DELETE_MODE_I18N,
  choiceLabel,
  dataFolderStatusLine,
  dataFolderVolumeWarning,
  holdsTooNew,
  jobStepCopy,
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
import { FolderList, ListBadge, StatusLine } from "@/components/folder-list";
import { DeleteNowModal } from "@/components/DeleteNowModal";
import {
  DataFolderExportPanel,
  type DataFolderExportControls,
  type DataFolderExportDestination,
} from "@/features/app/data-folder-export";
import {
  Button,
  JobProgressBar,
  Skeleton,
  SkeletonBar,
  SkeletonCard,
  type DropdownMenuItem,
} from "@/components/ui";
import { Text } from "@/components/ui/Text";
import { useTranslation } from "@/i18n";
import { mobileErrorI18nKey } from "@/lib/errorMessages";
import { isAndroidDocumentsDefaultGrant } from "@/platform/native/documentsGrant";
import { safHasDocuments } from "@/platform/native/safDataFolder";
import { useTooNew, useDataFolderService } from "@/platform/services";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";
import { DataFolderDeletePanel } from "./DataFolderDeletePanel";

interface DataFolderListSectionProps {
  list: DataFolderListDraft;
  here: HereDevice | null;
  /** The data folder in use wears In use, and removing its row asks first. Setup has none. */
  showInUse: boolean;
  /** The window's own work runs: nothing changes meanwhile. */
  disabled: boolean;
  /**
   * A newer Upriv wrote the list: it reads as this device's Default alone,
   * nothing in it changes, and this line says why.
   */
  tooNewLine: string;
  /** Any edit of the list. */
  onEdit?: () => void;
  applyBusy?: boolean;
  fromGate?: boolean;
  primaryAction: DataFolderPrimaryAction;
  canDelete: boolean;
  /**
   * Export data folder, with where its zip goes: each choice holding a data
   * folder offers Export in its menu. Only the Data folder window passes it.
   */
  onExportPanelChange?: (open: boolean) => void;
  exportControls?: DataFolderExportControls;
  exportDestination?: DataFolderExportDestination;
  stagedDeletes: readonly StagedDataFolderDelete[];
  onStageDelete: (staged: StagedDataFolderDelete) => void;
  onUnstageDelete: (row: number | null) => void;
}

/** A panel open inside a choice's card: its delete, or its export. One at a time. */
interface ChoicePanel {
  kind: "delete" | "export";
  choice: Choice<DataFolderChoice>;
}

/**
 * The data folder list as Setup and the Data folder window show it on a
 * phone: this device's picked folders and Default (Documents/Upriv) in their
 * order, each with its status, inline delete staging, sequential delete queue
 * progress, Select and Export in each data folder's menu (the Data
 * folder window), other devices, and the step the first folder still misses.
 */
export function DataFolderListSection({
  list,
  here,
  showInUse,
  disabled,
  tooNewLine,
  onEdit,
  applyBusy = false,
  fromGate = false,
  primaryAction,
  canDelete,
  onExportPanelChange,
  exportControls,
  exportDestination,
  stagedDeletes,
  onStageDelete,
  onUnstageDelete,
}: DataFolderListSectionProps) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  const dataFolder = useDataFolderService();
  const listTooNew = holdsTooNew(useTooNew(), "data_folder_list");
  const { view, loadError, gate } = list;
  const hereId = here?.id ?? null;
  const savedHere = hereId ? list.saved[hereId] : undefined;
  const draftHere = hereId ? list.draft[hereId] : undefined;

  const {
    running: deleteRunning,
    waiting: deleteWaiting,
    deleteNowOffered,
    deleteNow,
    cancelQueued,
  } = useDataFolderDelete();
  const runningExport = exportControls?.job ?? null;
  const runningExportChoice: Choice<DataFolderChoice> | null = runningExport
    ? (runningExport.target.row ?? "default")
    : null;
  const dataFolderExporting = runningExportChoice !== null;
  // A running export keeps its panel open in its card, also when the window opens again.
  const [openPanel, setOpenPanel] = useState<ChoicePanel | null>(() =>
    runningExportChoice === null ? null : { kind: "export", choice: runningExportChoice },
  );
  const deleteSeqRef = useRef(0);
  const deleteSeqByChoiceRef = useRef(new Map<Choice<DataFolderChoice>, number>());
  const [confirmDeleteNow, setConfirmDeleteNow] = useState(false);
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

  // What each card showed last, so a closing card keeps its panel while it folds.
  const panelKindRef = useRef(new Map<Choice<DataFolderChoice>, ChoicePanel["kind"]>());
  useEffect(() => {
    if (openPanel) panelKindRef.current.set(openPanel.choice, openPanel.kind);
  }, [openPanel]);

  const pickFolder = useCallback(
    (initial: string | null = null) =>
      dataFolder.pickFolder(initial, t("modal.data_folder_setup.pick_folder_title")),
    [t, dataFolder],
  );

  if (loadError && !view) {
    return (
      <View style={styles.problem}>
        <Text
          accessibilityRole="alert"
          style={[typography.body, { color: colors.onErrorContainer }]}
        >
          {t(mobileErrorI18nKey(loadError, "modal.data_folder_setup.error_io"))}
        </Text>
        <Button label={t("action.retry")} variant="secondary" size="sm" onPress={list.reload} />
      </View>
    );
  }
  if (!view) {
    return (
      // Add folder, and the one choice every list has.
      <Skeleton label={t("modal.data_folder.loading")} style={styles.skeleton}>
        <View style={styles.addSkeleton}>
          <SkeletonBar width={112} />
        </View>
        <SkeletonCard height={122} />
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
  // A phone holds every vault while any data folder exports: `canStart` gates each choice.
  const exportAction = (choice: Choice<DataFolderChoice>): DropdownMenuItem[] =>
    exportControls
      ? [
          {
            id: "export_data_folder",
            label: t("modal.data_folder_export.action"),
            icon: "download",
            disabled:
              applyBusy || deleteQueueBusy || dataFolderExporting || !exportControls.canStart,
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
      return deleteNowOffered
        ? [
            {
              id: "delete_data_folder_now",
              label: t("modal.data_folder_delete.action_now"),
              icon: "trash",
              danger: true,
              onSelect: () => setConfirmDeleteNow(true),
            },
          ]
        : [];
    }
    const queued = queuedFor(choice);
    if (queued) {
      return [
        {
          id: "cancel_delete_data_folder",
          label: t("action.cancel"),
          icon: "close",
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
          icon: "pencil",
          disabled: applyBusy,
          checked: panelOpen("delete", choice),
          onSelect: () => toggleDeleteChoice(choice),
        },
        {
          id: "undo_delete_data_folder",
          label: t("modal.data_folder_delete.action_undo"),
          icon: "close",
          disabled: applyBusy,
          onSelect: () => {
            if (panelOpen("delete", choice)) setOpenPanel(null);
            onUnstageDelete(rowNum);
          },
        },
      ];
    }
    if (status?.state !== "ok" || (status.content !== "valid" && status.content !== "deleting"))
      return [];
    const resume = status.content === "deleting";
    return [
      ...(resume ? [] : exportAction(choice)),
      {
        id: resume ? "continue_delete_data_folder" : "delete_data_folder",
        label: t(
          resume ? "modal.data_folder_delete.action_continue" : "modal.data_folder_delete.action",
        ),
        icon: "trash",
        danger: true,
        more: !resume,
        disabled: applyBusy || dataFolderExporting,
        checked: panelOpen("delete", choice),
        onSelect: () => toggleDeleteChoice(choice),
      },
    ];
  };

  const choiceFooter = (choice: Choice<DataFolderChoice>) => {
    if (isDeletingChoice(choice) && deleteRunning && !deleteRunning.target.inUse) {
      return (
        <View style={[styles.footerBlock, { borderTopColor: colors.outlineVariant }]}>
          <JobProgressBar
            progress={deleteRunning.progress}
            startedAt={deleteRunning.startedAt}
            label={t("modal.data_folder_delete.title")}
            copy={jobStepCopy(deleteRunning.progress, DELETE_MODE_I18N[deleteRunning.mode].step)}
          />
          <Text style={[typography.caption, { color: colors.onSurfaceVariant }]}>
            {t("modal.data_folder_delete.running")}
          </Text>
          {deleteNowOffered ? (
            <View style={styles.footerActions}>
              <Button
                label={t("action.delete_now")}
                variant="danger"
                size="sm"
                onPress={() => setConfirmDeleteNow(true)}
              />
            </View>
          ) : null}
        </View>
      );
    }
    const queued = queuedFor(choice);
    if (queued && !queued.target.inUse) {
      return (
        <View style={[styles.footerRow, { borderTopColor: colors.outlineVariant }]}>
          <Text style={[typography.caption, styles.footerText, { color: colors.onSurfaceVariant }]}>
            {t("vault.status.queued")}
          </Text>
          <Button
            label={t("action.cancel")}
            variant="ghost"
            size="sm"
            onPress={() => cancelQueued(queued.id)}
          />
        </View>
      );
    }
    const staged = stagedFor(choice);
    if (staged && !panelOpen("delete", choice)) {
      return (
        <View style={[styles.footerRow, { borderTopColor: colors.outlineVariant }]}>
          <Text style={[typography.caption, styles.footerText, { color: colors.onErrorContainer }]}>
            {t(
              primaryAction === "apply"
                ? "modal.data_folder_delete.staged_apply"
                : "modal.data_folder_delete.staged_continue",
              { mode: t(DELETE_MODE_I18N[staged.mode].title) },
            )}
          </Text>
          <Button
            label={t("folder_list.action.undo_remove")}
            variant="ghost"
            size="sm"
            disabled={applyBusy}
            onPress={() => onUnstageDelete(rowOf(choice))}
          />
        </View>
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
        canDelete={canDelete}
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
  // A phone checks Default only while it is the data folder, or nothing is; a
  // check that failed says so.
  const defaultStatus =
    list.defaultStatus &&
    (list.defaultStatus.content !== null || list.defaultStatus.state !== "ok") ? (
      <StatusLine
        line={
          // Empty until Documents is confirmed, also when a data folder is there.
          list.defaultStatus.content === "empty"
            ? { tone: "ok", text: t("folder_list.data_folder.phone_default") }
            : dataFolderStatusLine(list.defaultStatus, t)
        }
      />
    ) : null;
  // What the first folder still needs, inside its card under the status that
  // names the problem (desktop parity): Check again for a folder whose check
  // failed. A path the rules refuse says why on its row, and checking it
  // again changes nothing. Setup deletes before it opens one, so only Apply
  // waits for a folder marked for deletion.
  const opensStaged = primaryAction === "apply" && opensStagedDelete(list, stagedDeletes);
  const firstCheckAgain =
    !opensStaged && gate.problem !== undefined && gate.problem !== "folder_list.status.refused";
  const firstFooter = opensStaged ? (
    <Text
      accessibilityRole="alert"
      style={[typography.caption, { color: colors.onErrorContainer }]}
    >
      {t("modal.data_folder.staged_first")}
    </Text>
  ) : null;

  return (
    <View style={styles.wrap}>
      {view.explicit ? (
        <Text style={typography.caption}>
          {t("modal.data_folder_setup.env_override", { path: view.explicit })}
        </Text>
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
            description: t("folder_list.choice.default_desc_android"),
            status:
              isDeletingChoice("default") || queuedFor("default") !== null ? null : defaultStatus,
          },
        ]}
        lockedHint={listTooNew ? tooNewLine : null}
        disabled={disabled}
        rowInUse={rowInUse}
        rowEditBlocked={rowEditBlocked}
        choiceBlocked={choiceBlocked}
        choiceBadge={choiceBadge}
        choiceFooter={choiceFooter}
        choiceActions={choiceActions}
        openChoicePanel={openPanel?.choice ?? null}
        renderChoicePanel={renderChoicePanel}
        onRowPanelOpen={() => setOpenPanel(null)}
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
        confirmRemove={confirmRemove}
        pickFolder={pickFolder}
        pickedChoice={(picked) => (isAndroidDocumentsDefaultGrant(picked) ? "default" : null)}
        onChange={(groups) => {
          list.setDraft(groups);
          onEdit?.();
        }}
      />
      {volumeWarning ? <Text style={typography.caption}>{t(volumeWarning)}</Text> : null}
      {list.first === "default" && list.defaultStatus?.content === "empty" && !safHasDocuments() ? (
        <Text style={typography.caption}>
          {t("modal.data_folder.android_documents_missing_note")}
        </Text>
      ) : null}
      <DeleteNowModal
        open={confirmDeleteNow && deleteNowOffered}
        subject="data_folder"
        contextTitle={runningTargetLabel}
        onCancel={() => setConfirmDeleteNow(false)}
        onConfirm={() => {
          setConfirmDeleteNow(false);
          deleteNow();
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  skeleton: { gap: spacing.sm },
  addSkeleton: { height: 36, alignItems: "flex-end", justifyContent: "center" },
  wrap: { gap: spacing.md },
  problem: { gap: spacing.sm },
  footerBlock: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: spacing.md,
    gap: spacing.sm,
  },
  footerRow: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: spacing.sm,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
  },
  footerText: { flex: 1 },
  footerActions: {
    flexDirection: "row",
    justifyContent: "flex-end",
  },
});
