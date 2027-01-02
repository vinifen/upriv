import { type ReactNode, useEffect, useMemo, useState } from "react";
import { StyleSheet, View } from "react-native";
import {
  BACKUP_EXPORT_PROGRESS_COPY,
  BACKUP_MOVE_PROGRESS_COPY,
  BACKUP_WRITE_PROGRESS_COPY,
  DEFAULT_DELETE_MODE,
  DELETE_MODE_I18N,
  backupExportFilename,
  backupFolderTitles,
  backupListSections,
  backupMoveFolders,
  backupPanelRow,
  backupSectionSelection,
  deleteModeOverwrites,
  jobStepCopy,
  queuedBackupKeys,
  toggleBackupSection,
  vaultEditLockedI18nKey,
  type DeleteMode,
  type QueuedBackupState,
  type QueuedDelete,
  type VaultBackupEntry,
  type VaultListItem,
} from "@upriv/shared";
import {
  useBackupPanel,
  useToast,
  useVaultBackups,
  type BackupExportJob,
  type BackupMoveJob,
  type BackupPanel,
  type DeleteQueueView,
  type PasswordChangeBackupStep,
  type ToastState,
  type VaultBackupJob,
  type VaultCloseBackupWork,
} from "@upriv/shared/react";
import { DeleteNowModal } from "@/components/DeleteNowModal";
import { shownPath } from "@/components/folder-list";
import {
  Button,
  ContentSkeleton,
  JobProgressBar,
  JobStopButton,
  Modal,
  ModalFooterActions,
  Toast,
} from "@/components/ui";
import { Text } from "@/components/ui/Text";
import type { ExportFolder } from "@/hooks/useExportFolder";
import { useTranslation, type I18nKey } from "@/i18n";
import { mobileErrorI18nKey } from "@/lib/errorMessages";
import { useBackupService } from "@/platform/services";
import { useTheme } from "@/theme";
import { colorAlpha, radii, spacing } from "@/theme/tokens";
import { BackupDeleteStep } from "./BackupDeleteStep";
import { BackupExportFolderStep } from "./BackupExportPanel";
import { BackupJobProgress } from "./BackupJobProgress";
import { BackupMoveFolderStep } from "./BackupMovePanel";
import { BackupRenameEditor, BackupRow, type BackupWork } from "./BackupRow";
import { BackupSection } from "./BackupSection";
import { BackupSelectionBar } from "./BackupSelectionBar";

interface VaultBackupsModalProps {
  vault: VaultListItem | null;
  open: boolean;
  /** Back up now runs only while this vault is closed and idle (`vaultCanBackUpNow`). */
  canBackUpNow: boolean;
  /** This vault’s waiting or running manual backup. Survives closing the modal. */
  backupJob: VaultBackupJob | null;
  /** This vault's close writing its backup, and when its Stop was asked. */
  closeBackup: (VaultCloseBackupWork & { stoppingSince: number | null }) | null;
  onBackUpNow: () => void;
  /** Ask the running Back up now to stop; core removes its unfinished zip. */
  onStopBackup: () => void;
  /** Tell that close to finish the Close now way: the zip stops, the close ends. */
  onStopCloseBackup: () => void;
  /** This vault's password change writing its Back up first zip. */
  changeBackup: PasswordChangeBackupStep | null;
  /** Stop only that zip: the password change goes on without it. */
  onStopChangeBackup: () => void;
  /**
   * Bumped when Back up now, a close's backup, Back up first, or a delete of
   * this vault's backups ends, so the open list reloads.
   */
  listRefreshToken: number;
  onClose: () => void;
  onCreateVaultFromBackup?: (backup: VaultBackupEntry) => void;
  /** The folder a backup export writes into, kept by the vault list for the next one. */
  exportFolder: ExportFolder;
  /** The backup export in flight, of any vault. Survives closing the modal. */
  exportJob: BackupExportJob | null;
  /** Export these backups of this vault into `destDir`. */
  onExport: (keys: readonly string[], destDir: string) => void;
  /** Another export is running, so this one cannot start. */
  onExportBusy: () => void;
  /** Ask the running export to stop (`job_stop`); core removes its unfinished file. */
  onStopExport: () => void;
  /** The move in flight, of any vault. Survives closing the modal. */
  moveJob: BackupMoveJob | null;
  /** Move these backups of this vault into a folder of this device's lists, by key. */
  onMove: (keys: readonly string[], folder: string) => void;
  /** Ask the running move to stop: what is moved already stays moved. */
  onStopMove: () => void;
  /** The list's own toast, which this window covers: shown here while it is open. */
  listToast: ToastState | null;
  onDismissListToast: () => void;
  /** Deleting backups is allowed now (`action.delete_backups`). */
  deleteAllowed: boolean;
  /** The delete queue, which the list owns: a delete outlives this window. */
  deleteQueue: DeleteQueueView;
  /**
   * Put a delete of these backups in the queue. Core deletes them in the
   * vault's Overwriting mode, and a key whose delete did not finish goes on
   * with the mode it began with; `mode` stands for them in the queue (its
   * step, and whether Delete now applies). False when the queue refuses it.
   */
  onDelete: (keys: readonly string[], mode: DeleteMode, now: boolean) => boolean;
  /** Take a waiting delete out of the queue. */
  onCancelDelete: (id: string) => void;
  /** Delete now for the running delete (`job_hurry`), once its window confirmed it. */
  onDeleteNow: () => void;
}

export function VaultBackupsModal({
  vault,
  open,
  canBackUpNow,
  backupJob,
  closeBackup,
  onBackUpNow,
  onStopBackup,
  onStopCloseBackup,
  changeBackup,
  onStopChangeBackup,
  listRefreshToken,
  onClose,
  onCreateVaultFromBackup,
  exportFolder,
  exportJob,
  onExport,
  onExportBusy,
  onStopExport,
  moveJob,
  onMove,
  onStopMove,
  listToast,
  onDismissListToast,
  deleteAllowed,
  deleteQueue,
  onDelete,
  onCancelDelete,
  onDeleteNow,
}: VaultBackupsModalProps) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  const { toast, show, dismiss } = useToast();
  const showError = (error: unknown, fallback: I18nKey) =>
    show(t(mobileErrorI18nKey(error, fallback)));
  const vaultId = vault?.id ?? null;
  const {
    folders,
    everyFolder,
    inUse,
    error,
    isBusy,
    pin,
    renameBackup,
    forgetFolder,
    retryFolder,
    reload,
  } = useVaultBackups(useBackupService(), vaultId, open, listRefreshToken);

  const sections = useMemo(() => backupListSections(folders, inUse), [folders, inUse]);
  const titles = useMemo(
    () => backupFolderTitles(everyFolder?.folders ?? [], t, shownPath),
    [everyFolder, t],
  );
  const backups = useMemo(
    () => folders.flatMap(({ listing }) => listing?.entries ?? []),
    [folders],
  );
  const listed = useMemo(() => backups.map(({ key }) => key), [backups]);

  /** This vault's backups a delete in the queue covers: shown as deleting or queued. */
  const covered = useMemo(
    () =>
      vaultId === null
        ? new Map<string, QueuedBackupState>()
        : queuedBackupKeys(vaultId, deleteQueue.running, deleteQueue.waiting),
    [deleteQueue.running, deleteQueue.waiting, vaultId],
  );
  // This vault's backup deletes in the queue, in order: the running one, then those waiting.
  const runningDelete =
    deleteQueue.running?.kind === "backups" && deleteQueue.running.vaultId === vaultId
      ? deleteQueue.running
      : null;
  const waitingDeletes = deleteQueue.waiting.filter(
    (item): item is Extract<QueuedDelete, { kind: "backups" }> =>
      item.kind === "backups" && item.vaultId === vaultId,
  );
  /** Zips whose delete started and did not finish, which no delete in the queue covers. */
  const unfinished = folders
    .flatMap(({ listing }) => listing?.deleting ?? [])
    .filter((zip) => !covered.has(zip.key));
  // Continue goes on with each zip's own mode; this one stands for them in the queue.
  const unfinishedMode: DeleteMode =
    unfinished.find((zip) => deleteModeOverwrites(zip.mode))?.mode ?? "none";

  const [chosen, setChosen] = useState<ReadonlySet<string>>(() => new Set());
  /** The chosen backups still in the list, in its order, but those a delete covers. */
  const selected = listed.filter((key) => chosen.has(key) && !covered.has(key));
  /** Delete now waiting for its window: of the running delete, or of the unfinished ones. */
  const [deleteNowFor, setDeleteNowFor] = useState<{ jobId: string } | "unfinished" | null>(null);
  useEffect(() => {
    if (open) return;
    setChosen(new Set());
    setDeleteNowFor(null);
  }, [open, vaultId]);

  const canMove = (keys: readonly string[]) =>
    backupMoveFolders(everyFolder?.order ?? [], keys).length > 0;
  const {
    panel,
    toggle: togglePanel,
    close: closePanel,
    confirmExport,
  } = useBackupPanel({
    open,
    listed,
    canMove,
    exportFolder,
    exporting: exportJob !== null,
    onExportBusy,
    onExport,
  });
  const deletePanel = panel?.kind === "delete" ? panel : null;

  if (!open || !vault) return null;

  const shownMove = moveJob !== null && moveJob.vaultId === vault.id ? moveJob : null;
  const shownExport = exportJob !== null && exportJob.vaultId === vault.id ? exportJob : null;
  /** What works on a backup now: the export that copies it, or the move that takes it. */
  const workOn = (key: string): BackupWork | null =>
    shownMove?.keys.includes(key) ? "move" : shownExport?.keys.includes(key) ? "export" : null;
  /** A single backup has nothing to multi-select: row actions cover it. */
  const selectable = backups.length > 1;
  /** The vault's Overwriting setting: what a delete of its backups goes by, named above Delete. */
  const overwrite = vault.overwrite ?? DEFAULT_DELETE_MODE;

  const pinBackups = (keys: readonly string[]) => {
    void pin(keys).catch((err: unknown) => showError(err, "toast.backup_pin_failed"));
  };

  /** Put the confirmed backups in the delete queue; the selection lets them go. */
  const confirmDelete = (step: BackupPanel) => {
    if (!onDelete(step.keys, overwrite, false)) {
      show(t("toast.backup_delete_failed"));
      return;
    }
    setChosen((current) => new Set([...current].filter((key) => !step.keys.includes(key))));
    closePanel(step);
  };

  /** Continue the deletes that did not finish, or Delete now for them (`now`). */
  const finishUnfinished = (now: boolean) => {
    if (unfinished.length === 0 || !deleteAllowed) return;
    const keys = unfinished.map((zip) => zip.key);
    if (!onDelete(keys, unfinishedMode, now)) show(t("toast.backup_delete_failed"));
  };

  // The queue can advance while the confirmation is open, even within this vault.
  const confirmingRunning =
    deleteNowFor !== null &&
    deleteNowFor !== "unfinished" &&
    deleteNowFor.jobId === runningDelete?.id &&
    deleteQueue.deleteNowOffered;

  const confirmDeleteNow = () => {
    if (confirmingRunning) onDeleteNow();
    else if (deleteNowFor === "unfinished") finishUnfinished(true);
    setDeleteNowFor(null);
  };

  /** The open Move, Export, or Rename. Delete asks under the list. */
  const stepPanel = (step: BackupPanel): ReactNode => {
    const { kind, keys } = step;
    const entries = backups.filter((entry) => keys.includes(entry.key));
    const cancel = () => closePanel(step);
    if (kind === "move" && everyFolder) {
      return (
        <BackupMoveFolderStep
          key={keys.join("\n")}
          keys={keys}
          folders={everyFolder}
          titles={titles}
          onCancel={cancel}
          onConfirm={(moved, folder) => {
            cancel();
            onMove(moved, folder);
          }}
        />
      );
    }
    if (kind === "export") {
      return (
        <BackupExportFolderStep
          folder={exportFolder}
          hint={t("vault.export.dialog.folder_hint", {
            filename: backupExportFilename(entries, vault.id, 1, keys.length),
            numbered: backupExportFilename(entries, vault.id, 2, keys.length),
          })}
          title={exportTitle(keys.length)}
          onConfirm={confirmExport}
          onCancel={cancel}
        />
      );
    }
    if (kind === "rename" && entries.length === 1) {
      return (
        <BackupRenameEditor
          initial={entries[0].name}
          room={entries[0].nameRoom}
          busy={isBusy}
          onSave={(name) => {
            void renameBackup(entries[0].key, name.trim()).then(cancel, (err: unknown) =>
              showError(err, "toast.backup_rename_failed"),
            );
          }}
          onCancel={cancel}
        />
      );
    }
    return null;
  };

  const exportTitle = (count: number) =>
    count > 1 ? t("modal.backup.export_count", { count: String(count) }) : undefined;
  const exportProgress = (job: BackupExportJob) => (
    <BackupJobProgress
      title={exportTitle(job.keys.length)}
      label={t("modal.backup.export")}
      progress={job.progress}
      startedAt={job.startedAt}
      copy={BACKUP_EXPORT_PROGRESS_COPY}
      action={
        <JobStopButton
          size="sm"
          stoppingSince={job.stoppingSince}
          stoppable={job.progress?.stoppable ?? true}
          onStop={onStopExport}
          label={t("modal.backup.export_stop")}
          stoppingLabel={t("modal.backup.export_stopping")}
        />
      }
      note={t("modal.backup.export_background_note")}
    />
  );
  const moveProgress = (job: BackupMoveJob) => (
    <BackupJobProgress
      title={
        job.keys.length > 1
          ? t("modal.backup.move_count", { count: String(job.keys.length) })
          : undefined
      }
      label={t("modal.backup.move")}
      progress={job.progress}
      startedAt={job.startedAt}
      copy={BACKUP_MOVE_PROGRESS_COPY}
      action={
        <JobStopButton
          size="sm"
          stoppingSince={job.stoppingSince}
          stoppable={job.progress?.stoppable ?? true}
          onStop={onStopMove}
        />
      }
      note={t("modal.backup.move_background_note")}
    />
  );
  /** The open step about `row`'s backup alone, under its row, or about several (`null`), under the list. */
  const stepAt = (row: string | null): ReactNode =>
    panel && panel.kind !== "delete" && backupPanelRow(panel.keys) === row
      ? stepPanel(panel)
      : null;
  /** The running move and export, each in the same place as its step. */
  const moveAt = (row: string | null): ReactNode =>
    shownMove && backupPanelRow(shownMove.keys) === row ? moveProgress(shownMove) : null;
  const exportAt = (row: string | null): ReactNode =>
    shownExport && backupPanelRow(shownExport.keys) === row ? exportProgress(shownExport) : null;

  // The backup this vault is writing (Back up now, a close's backup, or a
  // password change's Back up first), with its Stop where Back up now was.
  const running = backupJob
    ? {
        ...backupJob,
        label: t("modal.backup.backup_now"),
        onStop: onStopBackup,
        hint: backupJob.queued ? t("modal.backup.queued_note") : null,
      }
    : closeBackup
      ? {
          ...closeBackup,
          label: t("modal.backup.lock_backup"),
          onStop: onStopCloseBackup,
          hint: t("modal.backup.lock_backup_hint"),
        }
      : changeBackup
        ? {
            ...changeBackup,
            label: t("modal.backup.change_backup"),
            onStop: onStopChangeBackup,
            hint: t("modal.backup.change_backup_hint"),
          }
        : null;
  const deletingTitle = (count: number) =>
    count === 1
      ? t("modal.backup.deleting_count_one")
      : t("modal.backup.deleting_count", { count: String(count) });
  // This vault's backup deletes, in queue order: the running one with its bar
  // and Delete now while it overwrites, then each waiting one with its Cancel.
  const deletePanels: { id: string; panel: ReactNode }[] = [
    ...(runningDelete
      ? [
          {
            id: runningDelete.id,
            panel: (
              <BackupJobProgress
                title={deletingTitle(runningDelete.keys.length)}
                label={deletingTitle(runningDelete.keys.length)}
                progress={runningDelete.progress}
                startedAt={runningDelete.startedAt}
                copy={jobStepCopy(
                  runningDelete.progress,
                  DELETE_MODE_I18N[runningDelete.mode].step,
                )}
                action={
                  deleteQueue.deleteNowOffered ? (
                    <Button
                      label={t("action.delete_now")}
                      variant="danger"
                      size="sm"
                      onPress={() => setDeleteNowFor({ jobId: runningDelete.id })}
                    />
                  ) : undefined
                }
              />
            ),
          },
        ]
      : []),
    ...waitingDeletes.map((item) => ({
      id: item.id,
      panel: (
        <BackupJobProgress
          title={deletingTitle(item.keys.length)}
          label={deletingTitle(item.keys.length)}
          progress={null}
          startedAt={null}
          copy={jobStepCopy(null, DELETE_MODE_I18N[item.mode].step)}
          action={
            <Button
              label={t("action.cancel")}
              variant="secondary"
              size="sm"
              onPress={() => onCancelDelete(item.id)}
            />
          }
          note={t("modal.delete.queued_note")}
        />
      ),
    })),
  ];
  const rotatingChosen = backups
    .filter((entry) => !entry.pinned && selected.includes(entry.key))
    .map(({ key }) => key);
  const listExport = exportAt(null);
  const listMove = moveAt(null);
  const listStep = stepAt(null);
  // What is about several backups and the selection's actions sit under the
  // list, so choosing a row never moves the rows. The actions come last, so
  // they stay where they are when a panel opens above them.
  const footer =
    listExport || listMove || listStep || deletePanels.length > 0 || selected.length > 0 ? (
      <View style={styles.footer}>
        {[
          { id: "export", panel: listExport },
          { id: "move", panel: listMove },
          ...deletePanels,
          { id: "step", panel: listStep },
        ].map(({ id, panel: content }) =>
          content ? (
            <View key={id} style={[styles.listPanel, { backgroundColor: colors.surfaceContainer }]}>
              {content}
            </View>
          ) : null,
        )}
        {selected.length > 0 ? (
          <BackupSelectionBar
            selectedCount={selected.length}
            canPin={rotatingChosen.length > 0}
            pinDisabled={isBusy || rotatingChosen.some((key) => workOn(key) !== null)}
            onPin={() => pinBackups(rotatingChosen)}
            moveDisabled={
              isBusy || !canMove(selected) || selected.some((key) => workOn(key) !== null)
            }
            exportDisabled={isBusy || selected.some((key) => workOn(key) === "move")}
            deleteDisabled={
              isBusy || !deleteAllowed || selected.some((key) => workOn(key) !== null)
            }
            openPanel={panel?.batch ? panel.kind : null}
            onPanel={(kind) => togglePanel(kind, selected, true)}
          />
        ) : null}
      </View>
    ) : undefined;
  const deleteLockedKey = vaultEditLockedI18nKey("action.delete_backups");

  return (
    <Modal
      open={open}
      title={t("modal.backup.title")}
      titleIcon="archive"
      contextTitle={vault.displayName}
      onClose={onClose}
      size="list"
      overlay={
        toast ? (
          <Toast toast={toast} onDismiss={dismiss} />
        ) : (
          <Toast toast={listToast} onDismiss={onDismissListToast} />
        )
      }
      footer={footer}
    >
      <Text style={[typography.bodyMuted, styles.hint]}>{t("modal.backup.hint")}</Text>

      <View style={styles.list}>
        <View style={styles.running}>
          <View style={styles.backUpRow}>
            <View style={styles.backUpStatus}>
              {running ? (
                // Stop counts its own wait; the bar shows the zip until then.
                running.stoppingSince === null ? (
                  <View style={styles.running}>
                    <JobProgressBar
                      progress={running.progress}
                      startedAt={running.startedAt}
                      label={running.label}
                      copy={BACKUP_WRITE_PROGRESS_COPY}
                    />
                  </View>
                ) : null
              ) : canBackUpNow ? null : (
                <Text style={typography.caption}>{t("modal.backup.backup_now_blocked")}</Text>
              )}
            </View>
            {running ? (
              <JobStopButton
                size="sm"
                key={backupJob?.id}
                cancel={backupJob?.queued}
                stoppingSince={running.stoppingSince}
                stoppable={running.progress?.stoppable ?? true}
                onStop={running.onStop}
              />
            ) : (
              <Button
                label={t("modal.backup.backup_now")}
                variant="secondary"
                size="sm"
                disabled={!canBackUpNow || isBusy}
                onPress={onBackUpNow}
              />
            )}
          </View>
          {running?.hint ? <Text style={typography.caption}>{running.hint}</Text> : null}
          {!deleteAllowed && deleteLockedKey ? (
            <Text style={typography.caption}>{t(deleteLockedKey)}</Text>
          ) : null}
        </View>

        {unfinished.length > 0 ? (
          <UnfinishedDeletesNotice
            count={unfinished.length}
            deleteNowOffered={deleteModeOverwrites(unfinishedMode)}
            disabled={!deleteAllowed}
            onContinue={() => finishUnfinished(false)}
            onDeleteNow={() => setDeleteNowFor("unfinished")}
          />
        ) : null}

        {error !== null ? (
          <View style={[styles.message, { backgroundColor: colors.surfaceContainer }]}>
            <Text
              accessibilityRole="alert"
              style={[typography.body, styles.centered, { color: colors.onErrorContainer }]}
            >
              {t(mobileErrorI18nKey(error, "modal.backup.load_failed"))}
            </Text>
            <Button label={t("action.retry")} variant="secondary" size="sm" onPress={reload} />
          </View>
        ) : sections.length > 0 ? null : everyFolder === null ||
          folders.some(({ reading }) => reading) ? (
          <ContentSkeleton label={t("modal.backup.loading")} />
        ) : (
          <View style={[styles.message, { backgroundColor: colors.surfaceContainer }]}>
            <Text style={[typography.caption, styles.centered]}>{t("modal.backup.empty")}</Text>
          </View>
        )}

        {sections.map((section) => {
          // A backup a delete in the queue covers is not chosen again.
          const choosable = section.keys.filter((key) => !covered.has(key));
          return (
            <BackupSection
              key={section.id}
              section={section}
              title={titles.get(section.id) ?? section.path}
              selection={backupSectionSelection(choosable, new Set(selected))}
              onToggleSection={
                selectable && choosable.length > 0
                  ? () => setChosen((current) => toggleBackupSection(current, choosable))
                  : undefined
              }
              selectionLocked={panel?.batch ?? false}
              covered={covered}
              busy={isBusy}
              renderRow={(entry) => {
                const { key } = entry;
                return (
                  <BackupRow
                    key={key}
                    entry={entry}
                    checked={selectable && selected.includes(key)}
                    selectionLocked={panel?.batch ?? false}
                    onToggleSelected={
                      selectable
                        ? () => setChosen((current) => toggleBackupSection(current, [key]))
                        : undefined
                    }
                    work={workOn(key)}
                    queued={covered.get(key) ?? null}
                    busy={isBusy}
                    deleteAllowed={deleteAllowed}
                    folderAnswers={section.answers}
                    movable={canMove([key])}
                    openPanel={panel && !panel.batch && panel.keys[0] === key ? panel.kind : null}
                    onPanel={(kind) => togglePanel(kind, [key])}
                    panel={stepAt(key) ?? moveAt(key) ?? exportAt(key)}
                    onCreateVault={
                      onCreateVaultFromBackup ? () => onCreateVaultFromBackup(entry) : undefined
                    }
                    onPin={entry.pinned ? undefined : () => pinBackups([key])}
                  />
                );
              }}
              onRetry={() => retryFolder(section.id)}
              onForget={() => {
                void forgetFolder(section.id).catch((err: unknown) =>
                  showError(err, "toast.backup_forget_failed"),
                );
              }}
            />
          );
        })}

        {deletePanel ? (
          <BackupDeleteStep
            key={deletePanel.keys.join("\n")}
            vaultId={vault.id}
            keys={deletePanel.keys}
            mode={overwrite}
            disabled={!deleteAllowed || isBusy}
            onConfirm={() => confirmDelete(deletePanel)}
            onCancel={() => closePanel(deletePanel)}
          />
        ) : null}
      </View>
      {/* A native modal of its own, shown above this window. */}
      <DeleteNowModal
        open={confirmingRunning || deleteNowFor === "unfinished"}
        subject="backups"
        contextTitle={vault.displayName}
        onCancel={() => setDeleteNowFor(null)}
        onConfirm={confirmDeleteNow}
      />
    </Modal>
  );
}

interface UnfinishedDeletesNoticeProps {
  count: number;
  /** One of them overwrites, so Delete now can end it early. */
  deleteNowOffered: boolean;
  /** Deleting backups is not allowed now. */
  disabled: boolean;
  onContinue: () => void;
  onDeleteNow: () => void;
}

/**
 * At the top of the list: zips whose delete started and did not finish.
 * Continue goes on with each one's mode; Delete now removes what is left with
 * no overwrite.
 */
function UnfinishedDeletesNotice({
  count,
  deleteNowOffered,
  disabled,
  onContinue,
  onDeleteNow,
}: UnfinishedDeletesNoticeProps) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  return (
    <View
      style={[
        styles.notice,
        {
          backgroundColor: colors.surfaceContainer,
          borderColor: colorAlpha(colors.vaultStatusRecovery, 0.4),
        },
      ]}
    >
      <Text accessibilityRole="text" style={[typography.body, { color: colors.onSurface }]}>
        {count === 1
          ? t("modal.backup.unfinished_notice_one")
          : t("modal.backup.unfinished_notice", { count: String(count) })}
      </Text>
      <ModalFooterActions layout="dialog">
        {deleteNowOffered ? (
          <Button
            label={t("action.delete_now")}
            variant="ghost"
            size="sm"
            disabled={disabled}
            onPress={onDeleteNow}
          />
        ) : null}
        <Button
          label={t("action.continue_delete")}
          variant="danger"
          size="sm"
          disabled={disabled}
          onPress={onContinue}
        />
      </ModalFooterActions>
    </View>
  );
}

const styles = StyleSheet.create({
  backUpRow: { flexDirection: "row", alignItems: "center", gap: spacing.md },
  backUpStatus: { flex: 1, minWidth: 0 },
  running: { gap: spacing.xs },
  message: {
    alignItems: "center",
    gap: spacing.md,
    borderRadius: radii.md,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.xl,
  },
  centered: { textAlign: "center" },
  hint: { marginBottom: spacing.md },
  list: { gap: spacing.md },
  footer: { gap: spacing.sm },
  listPanel: {
    borderRadius: radii.md,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  notice: {
    borderWidth: 1,
    borderRadius: radii.md,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    gap: spacing.sm,
  },
});
