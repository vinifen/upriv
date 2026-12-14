import { useCallback, useEffect, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import {
  DATA_FOLDER_LIST,
  DELETE_MODE_I18N,
  jobProgressLine,
  jobStepCopy,
  rowLabel,
  type DataFolderChoice,
  type Selection,
  dataFolderStatusLine,
  dataFolderVolumeWarning,
  holdsTooNew,
  selectionHere,
  type FolderRow,
  type HereDevice,
} from "@upriv/shared";
import {
  type DataFolderListDraft,
  useDataFolderDelete,
  type DataFolderDeleteRunning,
  type DataFolderDeleteModalTarget,
} from "@upriv/shared/react";
import { FolderList, StatusLine, type FolderChoiceAction } from "@/components/folder-list";
import { DeleteNowModal } from "@/components/DeleteNowModal";
import { DataFolderDeleteModal } from "./DataFolderDeleteModal";
import { Button, ElapsedTime } from "@/components/ui";
import { useTranslation } from "@/i18n";
import { mobileErrorI18nKey } from "@/lib/errorMessages";
import { isAndroidDocumentsDefaultGrant } from "@/platform/native/documentsGrant";
import { useTooNew, useDataFolderService } from "@/platform/services";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";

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
  canDelete: boolean;
  dataFolderExporting?: boolean;
  onStartDelete?: () => void;
  onStartInUseDelete?: () => void;
}

/**
 * The data folder list as Setup and the Data folder window show it on a
 * phone: this device's picked folders with Default (Documents/Upriv) below
 * them, each with its status, the other devices, and the step the selected
 * folder still misses.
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
  canDelete,
  dataFolderExporting = false,
  onStartDelete,
  onStartInUseDelete,
}: DataFolderListSectionProps) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  const dataFolder = useDataFolderService();
  const listTooNew = holdsTooNew(useTooNew(), "data_folder_list");
  const { view, loadError, gate } = list;

  const { running: deleteRunning, deleteNowOffered, deleteNow } = useDataFolderDelete();
  const [deleteTarget, setDeleteTarget] = useState<DataFolderDeleteModalTarget | null>(null);
  const [confirmDeleteNow, setConfirmDeleteNow] = useState(false);
  useEffect(() => {
    if (!deleteNowOffered) setConfirmDeleteNow(false);
  }, [deleteNowOffered]);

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

  const hereId = here?.id ?? null;
  const inUse =
    showInUse && !view.explicit ? selectionHere(list.saved, hereId, DATA_FOLDER_LIST) : null;
  const savedHere = hereId ? list.saved[hereId] : undefined;
  const draftHere = hereId ? list.draft[hereId] : undefined;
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
  const confirmDelete = (row: FolderRow) =>
    inUse === row.number ? t("modal.data_folder.delete_in_use") : null;
  const rowInUse = (row: FolderRow) => deleteRunning?.target.row === row.number;
  const choiceActions = (choice: Selection<DataFolderChoice>): FolderChoiceAction[] => {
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
    if (deleteRunning && deleteRunning.target.row === rowNum) {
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
        disabled: applyBusy,
        onPress: () => setDeleteTarget({ row: rowNum, rowPath, label, fromGate }),
      },
    ];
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
              deleteRunning?.target.row === null ? (
                <RunningDeleteRowStatus running={deleteRunning} />
              ) : (
                defaultStatus
              ),
          },
        ]}
        lockedHint={listTooNew ? tooNewLine : null}
        disabled={disabled}
        noneChecked={noneChecked}
        rowInUse={rowInUse}
        choiceActions={choiceActions}
        renderStatus={(path, row) =>
          deleteRunning?.target.row === row.number ? (
            <RunningDeleteRowStatus running={deleteRunning} />
          ) : (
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
      <DataFolderDeleteModal
        target={deleteTarget}
        canDelete={canDelete}
        dataFolderExporting={dataFolderExporting}
        onStartDelete={onStartDelete}
        onStartInUse={onStartInUseDelete}
        onClose={() => setDeleteTarget(null)}
      />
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

function RunningDeleteRowStatus({ running }: { running: DataFolderDeleteRunning }) {
  const { t } = useTranslation();
  const { typography } = useTheme();
  if (running.startedAt === null)
    return <Text style={typography.caption}>{t("vault.status.queued")}</Text>;
  const line = jobProgressLine(
    running.progress,
    jobStepCopy(running.progress, DELETE_MODE_I18N[running.mode].step),
  );
  return (
    <View style={styles.progress}>
      <Text style={typography.caption}>{t(line.key, line.params)}</Text>
      <ElapsedTime startedAt={running.startedAt} layout="inline" />
    </View>
  );
}

const styles = StyleSheet.create({
  progress: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm },
  wrap: { gap: spacing.md },
  problem: { gap: spacing.sm },
  retry: { alignSelf: "flex-start" },
});
