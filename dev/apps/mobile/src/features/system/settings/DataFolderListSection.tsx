import { useCallback, useEffect, useRef, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import {
  DATA_FOLDER_LIST,
  DELETE_MODE_I18N,
  dataFolderStatusLine,
  dataFolderVolumeWarning,
  holdsTooNew,
  jobStepCopy,
  rowLabel,
  selectionHere,
  type DataFolderChoice,
  type DataFolderConfirmAction,
  type FolderRow,
  type HereDevice,
  type Selection,
} from "@upriv/shared";
import {
  useDataFolderDelete,
  type DataFolderListDraft,
  type StagedDataFolderDelete,
} from "@upriv/shared/react";
import {
  FolderList,
  ListBadge,
  StatusLine,
  type FolderChoiceAction,
} from "@/components/folder-list";
import { DeleteNowModal } from "@/components/DeleteNowModal";
import { Button, JobProgressBar } from "@/components/ui";
import { useTranslation } from "@/i18n";
import { mobileErrorI18nKey } from "@/lib/errorMessages";
import { isAndroidDocumentsDefaultGrant } from "@/platform/native/documentsGrant";
import { useTooNew, useDataFolderService } from "@/platform/services";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";
import { DataFolderDeletePanel } from "./DataFolderDeletePanel";

interface DataFolderListSectionProps {
  list: DataFolderListDraft;
  here: HereDevice | null;
  /** The data folder in use wears In use, and deleting its row asks first. Setup has none. */
  showInUse: boolean;
  /** The window's own work runs: nothing changes meanwhile. */
  disabled: boolean;
  /** Another option of the window is chosen: no choice of the list shows chosen. */
  noneChecked?: boolean;
  /**
   * A newer Upriv wrote the list: it reads as this device's Default alone,
   * nothing in it changes, and this line says why.
   */
  tooNewLine: string;
  /** Any edit of the list. */
  onEdit?: () => void;
  applyBusy?: boolean;
  fromGate?: boolean;
  primaryAction: DataFolderConfirmAction;
  canDelete: boolean;
  dataFolderExporting?: boolean;
  selectionSwitching?: boolean;
  stagedDeletes: readonly StagedDataFolderDelete[];
  onStageDelete: (staged: StagedDataFolderDelete) => void;
  onUnstageDelete: (row: number | null) => void;
}

/**
 * The data folder list as Setup and the Data folder window show it on a
 * phone: this device's picked folders with Default (Documents/Upriv) above
 * them, each with its status, inline delete staging, sequential delete queue
 * progress, other devices, and the step the selected folder still misses.
 */
export function DataFolderListSection({
  list,
  here,
  showInUse,
  disabled,
  noneChecked = false,
  tooNewLine,
  onEdit,
  applyBusy = false,
  fromGate = false,
  primaryAction,
  canDelete,
  dataFolderExporting = false,
  selectionSwitching = false,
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
  const [deleteChoice, setDeleteChoice] = useState<Selection<DataFolderChoice> | null>(null);
  const deleteSeqRef = useRef(0);
  const deleteSeqByChoiceRef = useRef(new Map<Selection<DataFolderChoice>, number>());
  const [confirmDeleteNow, setConfirmDeleteNow] = useState(false);
  const deleteChoiceValid =
    deleteChoice === null ||
    (!applyBusy &&
      !dataFolderExporting &&
      !listTooNew &&
      view?.explicit === null &&
      (deleteChoice === "default" ||
        (() => {
          const savedRow = savedHere?.rows.find((row) => row.number === deleteChoice);
          const draftRow = draftHere?.rows.find((row) => row.number === deleteChoice);
          return Boolean(savedRow && draftRow && savedRow.path.trim() === draftRow.path.trim());
        })()));

  useEffect(() => {
    if (!deleteNowOffered) setConfirmDeleteNow(false);
  }, [deleteNowOffered]);

  useEffect(() => {
    if (!deleteChoiceValid) setDeleteChoice(null);
  }, [deleteChoiceValid]);

  useEffect(() => {
    if (noneChecked) setDeleteChoice(null);
  }, [noneChecked]);

  const pickFolder = useCallback(
    () => dataFolder.pickFolder(null, t("modal.data_folder_setup.pick_folder_title")),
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
    return <Text style={typography.bodyMuted}>{t("modal.data_folder.loading")}</Text>;
  }

  const inUse =
    showInUse && !view.explicit ? selectionHere(list.saved, hereId, DATA_FOLDER_LIST) : null;
  const selectedRow =
    typeof list.selection === "number"
      ? (list.draft[hereId ?? ""]?.rows.find((row) => row.number === list.selection) ?? null)
      : null;
  const selectedStatus =
    list.selection === "default"
      ? list.defaultStatus
      : selectedRow
        ? list.rowStatus(selectedRow.path)
        : null;
  const volumeWarning = noneChecked ? null : dataFolderVolumeWarning(selectedStatus);
  const anyInUseStaged = stagedDeletes.some((item) => item.target.inUse);

  const rowOf = (choice: Selection<DataFolderChoice>): number | null =>
    typeof choice === "number" ? choice : null;
  const stagedFor = (choice: Selection<DataFolderChoice>): StagedDataFolderDelete | null => {
    const rowNum = rowOf(choice);
    return stagedDeletes.find((item) => item.target.row === rowNum) ?? null;
  };
  const queuedFor = (choice: Selection<DataFolderChoice>) => {
    const rowNum = rowOf(choice);
    return deleteWaiting.find((item) => item.target.row === rowNum) ?? null;
  };
  const isDeletingChoice = (choice: Selection<DataFolderChoice>) =>
    deleteRunning !== null && deleteRunning.target.row === rowOf(choice);

  const confirmDelete = (row: FolderRow) =>
    inUse === row.number ? t("modal.data_folder.delete_in_use") : null;
  const rowInUse = (row: FolderRow) =>
    deleteRunning?.target.row === row.number ||
    deleteWaiting.some((item) => item.target.row === row.number);
  const rowEditBlocked = (row: FolderRow) =>
    stagedDeletes.some((item) => item.target.row === row.number)
      ? t("folder_list.row.staged_delete")
      : null;

  const choiceDisabled = (choice: Selection<DataFolderChoice>): boolean => {
    if (isDeletingChoice(choice) || queuedFor(choice) !== null) return true;
    const staged = stagedFor(choice);
    if (staged && !staged.target.inUse) return true;
    if (anyInUseStaged && inUse !== choice) return true;
    return false;
  };

  const choiceBadge = (choice: Selection<DataFolderChoice>) =>
    stagedFor(choice) ? <ListBadge kind="deleting" /> : null;

  const toggleDeleteChoice = (choice: Selection<DataFolderChoice>) => {
    if (deleteChoice === choice) {
      setDeleteChoice(null);
      return;
    }
    onEdit?.();
    deleteSeqRef.current += 1;
    deleteSeqByChoiceRef.current.set(choice, deleteSeqRef.current);
    setDeleteChoice(choice);
  };

  const choiceActions = (choice: Selection<DataFolderChoice>): FolderChoiceAction[] => {
    if (listTooNew || view.explicit !== null) return [];
    const rowNum = rowOf(choice);
    let status = list.defaultStatus;
    if (rowNum !== null) {
      const savedRow = savedHere?.rows.find((row) => row.number === rowNum);
      const draftRow = draftHere?.rows.find((row) => row.number === rowNum);
      if (!savedRow || !draftRow || savedRow.path.trim() !== draftRow.path.trim()) return [];
      status = list.rowStatus(draftRow.path);
    }
    if (isDeletingChoice(choice)) {
      return deleteNowOffered
        ? [
            {
              id: "delete_data_folder_now",
              label: t("modal.data_folder_delete.action_now"),
              icon: "trash",
              danger: true,
              onPress: () => setConfirmDeleteNow(true),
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
          onPress: () => cancelQueued(queued.id),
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
          selected: deleteChoice === choice,
          onPress: () => toggleDeleteChoice(choice),
        },
        {
          id: "undo_delete_data_folder",
          label: t("modal.data_folder_delete.action_undo"),
          icon: "close",
          disabled: applyBusy,
          onPress: () => {
            if (deleteChoice === choice) setDeleteChoice(null);
            onUnstageDelete(rowNum);
          },
        },
      ];
    }
    if (status?.state !== "ok" || (status.content !== "valid" && status.content !== "deleting"))
      return [];
    const resume = status.content === "deleting";
    return [
      {
        id: resume ? "continue_delete_data_folder" : "delete_data_folder",
        label: t(
          resume ? "modal.data_folder_delete.action_continue" : "modal.data_folder_delete.action",
        ),
        icon: "trash",
        danger: true,
        disabled: applyBusy || dataFolderExporting,
        selected: deleteChoice === choice,
        onPress: () => toggleDeleteChoice(choice),
      },
    ];
  };

  const choiceFooter = (choice: Selection<DataFolderChoice>) => {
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
    if (staged && deleteChoice !== choice) {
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

  const renderChoicePanel = (choice: Selection<DataFolderChoice>) => {
    if (listTooNew || view.explicit !== null) return null;
    const rowNum = rowOf(choice);
    let rowPath: string | null = null;
    if (rowNum !== null) {
      const savedRow = savedHere?.rows.find((row) => row.number === rowNum);
      const draftRow = draftHere?.rows.find((row) => row.number === rowNum);
      if (savedRow && draftRow && savedRow.path.trim() === draftRow.path.trim()) {
        rowPath = draftRow.path;
      } else {
        return null;
      }
    }
    const seq = deleteSeqByChoiceRef.current.get(choice) ?? 0;
    return (
      <DataFolderDeletePanel
        key={seq}
        target={{ row: rowNum, rowPath, fromGate }}
        initial={stagedFor(choice)}
        canDelete={canDelete}
        dataFolderExporting={dataFolderExporting}
        selectionSwitching={selectionSwitching}
        onStage={(staged) => {
          onStageDelete(staged);
          setDeleteChoice(null);
        }}
        onClose={() => setDeleteChoice((current) => (current === choice ? null : current))}
      />
    );
  };

  const runningRow = draftHere?.rows.find((row) => row.number === deleteRunning?.target.row);
  const runningTargetLabel = runningRow ? rowLabel(runningRow, t) : t("folder_list.choice.default");
  // A phone checks Default only while it is the data folder, or nothing is; a
  // check that failed says so.
  const defaultStatus =
    list.defaultStatus &&
    (list.defaultStatus.content !== null || list.defaultStatus.state !== "ok") ? (
      <StatusLine line={dataFolderStatusLine(list.defaultStatus, t)} />
    ) : null;
  // What the chosen folder still needs, inside its card under the status that
  // names the problem (desktop parity): Retry for a folder whose check
  // failed. A path the rules refuse says why on its row, and checking it
  // again changes nothing.
  const retryable = gate.problem !== undefined && gate.problem !== "folder_list.status.refused";
  const selectedFooter =
    noneChecked || !retryable ? null : (
      <Button
        label={t("action.retry")}
        variant="secondary"
        size="sm"
        disabled={disabled}
        onPress={list.retryStatuses}
        style={styles.retry}
      />
    );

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
        noneChecked={noneChecked}
        rowInUse={rowInUse}
        rowEditBlocked={rowEditBlocked}
        choiceDisabled={choiceDisabled}
        choiceBadge={choiceBadge}
        choiceFooter={choiceFooter}
        choiceActions={choiceActions}
        openChoicePanel={deleteChoice}
        renderChoicePanel={renderChoicePanel}
        onRowPanelOpen={() => setDeleteChoice(null)}
        renderStatus={(path, row) =>
          isDeletingChoice(row.number) || queuedFor(row.number) !== null ? null : (
            <StatusLine line={dataFolderStatusLine(list.rowStatus(path), t)} />
          )
        }
        selectionAttention={gate.attention}
        selectedFooter={selectedFooter}
        inUse={inUse}
        confirmDelete={confirmDelete}
        pickFolder={pickFolder}
        pickedChoice={(picked) => (isAndroidDocumentsDefaultGrant(picked) ? "default" : null)}
        onChange={(groups) => {
          list.setDraft(groups);
          onEdit?.();
        }}
      />
      {volumeWarning ? <Text style={typography.caption}>{t(volumeWarning)}</Text> : null}
      {!noneChecked && list.selection === "default" && list.defaultStatus?.content === "empty" ? (
        <Text style={typography.caption}>{t("modal.data_folder.android_documents_note")}</Text>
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
  wrap: { gap: spacing.md },
  problem: { gap: spacing.sm },
  retry: { alignSelf: "flex-start" },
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
