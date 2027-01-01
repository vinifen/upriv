import { type ReactNode, useEffect, useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  BACKUP_EXPORT_PROGRESS_COPY,
  BACKUP_MOVE_PROGRESS_COPY,
  BACKUP_WRITE_PROGRESS_COPY,
  DEFAULT_DELETE_MODE,
  DELETE_MODE_I18N,
  backupDeleteConfirmPhrase,
  backupExportFilename,
  backupExportRowKey,
  backupListSections,
  backupMoveDestinations,
  backupNameMaxChars,
  deleteModeOverwrites,
  deviceName,
  accountMarker,
  backupSectionSelection,
  fitBackupName,
  formatIsoDate,
  type DateFormat,
  fileNameOfPath,
  formatBytes,
  jobStepCopy,
  matchesBackupDeleteConfirmation,
  queuedBackupKeys,
  toggleBackupSection,
  vaultEditLockedI18nKey,
  type BackupListSection,
  type BackupNameRoom,
  type BackupSectionKind,
  type BackupSectionSelection,
  type DeleteMode,
  type QueuedBackupState,
  type QueuedDelete,
  type VaultBackupDeleting,
  type VaultBackupEntry,
  type VaultListItem,
} from "@upriv/shared";
import { useBackupService } from "@/platform/services";
import type { ExportFolder } from "@/hooks/useExportFolder";
import { useTranslation, type I18nKey } from "@/i18n";
import { mobileErrorI18nKey } from "@/lib/errorMessages";
import { RevealPathButton, useRevealFolder } from "@/components/RevealPathButton";
import { ListBadge, shownPath } from "@/components/folder-list";
import {
  Button,
  Checkbox,
  DropdownMenu,
  IconButton,
  JobProgressBar,
  JobStopButton,
  Modal,
  ModalFooterActions,
  Toast,
  type DropdownMenuItem,
} from "@/components/ui";
import { RevealedView } from "@/components/ui/RevealScrollView";
import { SettingsAccordionSection, ThemedInput } from "@/components/settings";
import { DeleteNowModal } from "@/components/DeleteNowModal";
import { Icon } from "@/components/icons";
import { useTheme } from "@/theme";
import { colorAlpha, radii, spacing } from "@/theme/tokens";
import {
  useDeviceRegistry,
  useBackupExportStep,
  useToast,
  useVaultBackups,
  type BackupExportJob,
  type BackupMoveJob,
  type ToastState,
  type DeleteQueueView,
  type PasswordChangeBackupStep,
  type VaultBackupJob,
  type VaultCloseBackupWork,
} from "@upriv/shared/react";
import { BackupExportFolderStep } from "./BackupExportPanel";
import { BackupJobProgress } from "./BackupJobProgress";
import { BackupMoveFolderStep } from "./BackupMovePanel";

/** What works on a backup now, for the list that owns it. */
type BackupWork = "export" | "move";

interface VaultBackupsModalProps {
  vault: VaultListItem | null;
  open: boolean;
  /** Back up now runs only while this vault is closed and idle (`vaultCanSaveBackupNow`). */
  canSaveNow: boolean;
  /** This vault’s waiting or running manual backup. Survives closing the modal. */
  saveJob: VaultBackupJob | null;
  /** This vault's close writing its backup, and when its Stop was asked. */
  closeBackup: (VaultCloseBackupWork & { stoppingSince: number | null }) | null;
  onSaveNow: () => void;
  /** Ask the running Back up now to stop; core removes its unfinished zip. */
  onStopSave: () => void;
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
  /** Move these backups of this vault into `destDir`, one of `destinations`. */
  onMove: (keys: readonly string[], destDir: string) => void;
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
  canSaveNow,
  saveJob,
  closeBackup,
  onSaveNow,
  onStopSave,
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
  const { dateFormat, t } = useTranslation();
  const { colors, typography } = useTheme();
  const { toast, show: showToast, dismiss: dismissToast } = useToast();
  const backupService = useBackupService();
  const vaultId = vault?.id ?? null;
  const {
    sections: folders,
    destinations,
    save,
    renameBackup,
    forgetFolder,
    resetBackups,
    isLoading,
    isBusy,
    error,
  } = useVaultBackups(backupService, vaultId, open, listRefreshToken);
  const backups = useMemo(() => folders.flatMap((folder) => folder.entries), [folders]);
  const sections = useMemo(() => backupListSections({ sections: folders }), [folders]);
  const rotatingBackups = useMemo(() => backups.filter((entry) => !entry.saved), [backups]);
  /** The backup whose name is being edited. */
  const [renaming, setRenaming] = useState<string | null>(null);

  const [moveStep, setMoveStep] = useState<{ keys: string[]; batch: boolean } | null>(null);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [deleteTargets, setDeleteTargets] = useState<string[] | null>(null);
  const [confirmText, setConfirmText] = useState("");
  /** Delete now waiting for its window: of the running delete, or of the unfinished ones. */
  const [deleteNowFor, setDeleteNowFor] = useState<{ jobId: string } | "unfinished" | null>(null);

  const rowKeys = useMemo(() => backups.map((entry) => entry.key), [backups]);
  /** A configured folder can take one of these. */
  const canMove = (keys: readonly string[]) =>
    backupMoveDestinations(destinations, keys, folders).length > 0;
  // The open Move step. It ends once nothing of it can move, as when a close
  // rotates its backup away.
  const moving = moveStep && canMove(moveStep.keys) ? moveStep : null;
  const shownMove = moveJob !== null && moveJob.vaultId === vaultId ? moveJob : null;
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
  const unfinished = useMemo(
    () => folders.flatMap((folder) => folder.deleting).filter((zip) => !covered.has(zip.key)),
    [covered, folders],
  );
  // Continue goes on with each zip's own mode; this one stands for them in the queue.
  const unfinishedMode: DeleteMode =
    unfinished.find((zip) => deleteModeOverwrites(zip.mode))?.mode ?? "none";
  const exportStep = useBackupExportStep({
    folder: exportFolder,
    open,
    listed: rowKeys,
    busy: exportJob !== null,
    onBusy: onExportBusy,
    onStart: onExport,
  });
  const shownExport = exportJob !== null && exportJob.vaultId === vaultId ? exportJob : null;
  /** What works on a backup now: the export that copies it, or the move that takes it. */
  const workOn = (key: string): BackupWork | null =>
    shownMove?.keys.includes(key) ? "move" : shownExport?.keys.includes(key) ? "export" : null;
  const someSelected = selected.size > 0;
  /** A single backup has nothing to multi-select: row actions cover it. */
  const selectable = backups.length > 1;
  const selectedRotatingKeys = rotatingBackups
    .map((entry) => entry.key)
    .filter((key) => selected.has(key));
  const deleteCount = deleteTargets?.length ?? 0;
  const canConfirmDelete =
    vault !== null &&
    deleteAllowed &&
    deleteTargets !== null &&
    deleteCount > 0 &&
    matchesBackupDeleteConfirmation(confirmText, vault.id, deleteCount);

  useEffect(() => {
    if (!open) {
      setMoveStep(null);
      setSelected(new Set());
      setDeleteTargets(null);
      setConfirmText("");
      setRenaming(null);
      setDeleteNowFor(null);
    }
  }, [open, vaultId]);

  useEffect(() => {
    setSelected((current) => {
      const next = new Set<string>();
      for (const key of current) {
        if (rowKeys.includes(key)) next.add(key);
      }
      return next;
    });
    setDeleteTargets(null);
    setConfirmText("");
  }, [rowKeys]);

  if (!open || !vault) return null;

  /** The vault's Overwriting setting: what a delete of its backups goes by, named above Delete. */
  const overwrite = vault.overwrite ?? DEFAULT_DELETE_MODE;

  const handleClose = () => {
    setSelected(new Set());
    setDeleteTargets(null);
    setConfirmText("");
    onClose();
  };

  const toggleSelected = (key: string) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleSection = (keys: readonly string[]) => {
    setSelected((current) => toggleBackupSection(current, keys));
  };

  // Each confirmation starts with nothing typed.
  const beginDelete = (keys: string[]) => {
    if (keys.length === 0 || !deleteAllowed) return;
    setDeleteTargets(keys);
    setConfirmText("");
  };

  const cancelDelete = () => {
    setDeleteTargets(null);
    setConfirmText("");
  };

  /** Put the confirmed backups in the delete queue; the selection lets them go. */
  const handleConfirmDelete = () => {
    if (!deleteTargets || !canConfirmDelete) return;
    const targets = deleteTargets;
    if (!onDelete(targets, overwrite, false)) {
      showToast(t("toast.backup_delete_failed"));
      return;
    }
    setSelected((current) => {
      const next = new Set(current);
      for (const key of targets) next.delete(key);
      return next;
    });
    setDeleteTargets(null);
    setConfirmText("");
  };

  /** Continue the deletes that did not finish, or Delete now for them (`now`). */
  const finishUnfinished = (now: boolean) => {
    if (unfinished.length === 0 || !deleteAllowed) return;
    const keys = unfinished.map((zip) => zip.key);
    if (!onDelete(keys, unfinishedMode, now)) showToast(t("toast.backup_delete_failed"));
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

  const handleSave = (key: string) => {
    void save([key]).catch((err: unknown) => {
      showToast(t(mobileErrorI18nKey(err, "toast.backup_save_failed")));
    });
  };

  const handleRename = (key: string, name: string) => {
    void renameBackup(key, name.trim())
      .then(() => setRenaming(null))
      .catch((err: unknown) => {
        showToast(t(mobileErrorI18nKey(err, "toast.backup_rename_failed")));
      });
  };

  const handleForget = (folder: string) => {
    void forgetFolder(folder).catch((err: unknown) => {
      showToast(t(mobileErrorI18nKey(err, "toast.backup_forget_failed")));
    });
  };

  const exportStepHint = (keys: readonly string[]) => {
    const chosen = backups.filter((entry) => keys.includes(entry.key));
    return t("vault.export.dialog.folder_hint", {
      filename: backupExportFilename(chosen, vault.id, 1, keys.length),
      numbered: backupExportFilename(chosen, vault.id, 2, keys.length),
    });
  };

  /** The folder step of `keys`, or the export already running for them. */
  const exportPanel = (keys: readonly string[] | null, running: BackupExportJob | null) => {
    const title = (count: number) =>
      count > 1 ? t("modal.backup.export_count", { count: String(count) }) : undefined;
    if (running) {
      return (
        <BackupJobProgress
          title={title(running.keys.length)}
          label={t("modal.backup.export")}
          progress={running.progress}
          startedAt={running.startedAt}
          copy={BACKUP_EXPORT_PROGRESS_COPY}
          action={
            <JobStopButton
              size="sm"
              stoppingSince={running.stoppingSince}
              stoppable={running.progress?.stoppable ?? true}
              onStop={onStopExport}
              label={t("modal.backup.export_stop")}
              stoppingLabel={t("modal.backup.export_stopping")}
            />
          }
          note={t("modal.backup.export_background_note")}
        />
      );
    }
    if (!keys) return null;
    return (
      <BackupExportFolderStep
        folder={exportFolder}
        hint={exportStepHint(keys)}
        title={title(keys.length)}
        onConfirm={exportStep.confirm}
        onCancel={exportStep.cancel}
      />
    );
  };

  // The backup this vault is writing (Back up now, a close's backup, or a
  // password change's Back up first), with its Stop where Back up now was.
  const running = saveJob
    ? {
        ...saveJob,
        label: t("modal.backup.backup_now"),
        onStop: onStopSave,
        hint: saveJob.queued ? t("modal.backup.queued_note") : null,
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

  const stepRowKey = exportStep.keys ? backupExportRowKey(exportStep.keys) : null;
  const runningRowKey = shownExport ? backupExportRowKey(shownExport.keys) : null;
  const rowExportPanel = (key: string) =>
    exportPanel(
      stepRowKey === key ? exportStep.keys : null,
      runningRowKey === key ? shownExport : null,
    );
  const listExportPanel = exportPanel(
    exportStep.keys && stepRowKey === null ? exportStep.keys : null,
    shownExport && runningRowKey === null ? shownExport : null,
  );
  const selectedKeys = rowKeys.filter((key) => selected.has(key));
  const runningMoveRowKey = shownMove ? backupExportRowKey(shownMove.keys) : null;
  const moveStepRowKey = moving && !moving.batch ? moving.keys[0] : null;
  /** The Move step, or the move already running. */
  const movePanel = (step: typeof moving, running: BackupMoveJob | null) => {
    if (running) {
      return (
        <BackupJobProgress
          title={
            running.keys.length > 1
              ? t("modal.backup.move_count", { count: String(running.keys.length) })
              : undefined
          }
          label={t("modal.backup.move")}
          progress={running.progress}
          startedAt={running.startedAt}
          copy={BACKUP_MOVE_PROGRESS_COPY}
          action={
            <JobStopButton
              size="sm"
              stoppingSince={running.stoppingSince}
              stoppable={running.progress?.stoppable ?? true}
              onStop={onStopMove}
            />
          }
          note={t("modal.backup.move_background_note")}
        />
      );
    }
    if (!step) return null;
    return (
      <BackupMoveFolderStep
        key={step.keys.join("\n")}
        keys={step.keys}
        folders={folders}
        destinations={destinations}
        onCancel={() => setMoveStep(null)}
        onConfirm={(keys, destDir) => {
          setMoveStep(null);
          onMove(keys, destDir);
        }}
      />
    );
  };
  const rowMovePanel = (key: string) =>
    movePanel(moveStepRowKey === key ? moving : null, runningMoveRowKey === key ? shownMove : null);
  const listMovePanel = movePanel(
    moving?.batch ? moving : null,
    shownMove && runningMoveRowKey === null ? shownMove : null,
  );
  const selectionBar =
    !moving && deleteTargets === null && someSelected ? (
      <BackupSelectionBar
        selectedCount={selected.size}
        saveCount={selectedRotatingKeys.length}
        saveDisabled={isBusy || selectedRotatingKeys.some((key) => workOn(key) !== null)}
        onSaveSelected={() => {
          void save(selectedRotatingKeys).catch((err: unknown) => {
            showToast(t(mobileErrorI18nKey(err, "toast.backup_save_failed")));
          });
        }}
        moveDisabled={
          isBusy || !canMove(selectedKeys) || selectedKeys.some((key) => workOn(key) !== null)
        }
        onMove={() => setMoveStep({ keys: selectedKeys, batch: true })}
        exportDisabled={selectedKeys.some((key) => workOn(key) === "move")}
        onExport={() => exportStep.begin(selectedKeys)}
        deleteDisabled={!deleteAllowed || selectedKeys.some((key) => workOn(key) !== null)}
        onDeleteSelected={() => beginDelete(selectedKeys)}
      />
    ) : null;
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
  // The selection's actions, an export of several, and the deletes sit under
  // the list, so choosing a row never moves the rows.
  const footer =
    listMovePanel || listExportPanel || deletePanels.length > 0 || selectionBar ? (
      <View style={styles.footer}>
        {listExportPanel ? (
          <View style={[styles.listPanel, { backgroundColor: colors.surfaceContainer }]}>
            {listExportPanel}
          </View>
        ) : null}
        {deletePanels.map(({ id, panel }) => (
          <View key={id} style={[styles.listPanel, { backgroundColor: colors.surfaceContainer }]}>
            {panel}
          </View>
        ))}
        {selectionBar}
        {listMovePanel ? (
          <View style={[styles.listPanel, { backgroundColor: colors.surfaceContainer }]}>
            {listMovePanel}
          </View>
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
      onClose={handleClose}
      panelClassName="max-w-2xl"
      overlay={
        toast ? (
          <Toast toast={toast} onDismiss={dismissToast} />
        ) : (
          <Toast toast={listToast} onDismiss={onDismissListToast} />
        )
      }
      footer={footer}
    >
      <Text style={[typography.bodyMuted, styles.hint]}>{t("modal.backup.hint")}</Text>

      {isLoading ? (
        <Text style={[typography.mono, styles.empty]}>{t("modal.backup.loading")}</Text>
      ) : error ? (
        <Text style={[styles.empty, { color: colors.onErrorContainer }]}>
          {t(mobileErrorI18nKey(error, "modal.backup.load_failed"))}
        </Text>
      ) : (
        <View style={styles.list}>
          <View style={styles.saveRunning}>
            <View style={styles.saveRow}>
              <View style={styles.saveStatus}>
                {running ? (
                  // Stop counts its own wait; the bar shows the zip until then.
                  running.stoppingSince === null ? (
                    <View style={styles.saveRunning}>
                      <JobProgressBar
                        progress={running.progress}
                        startedAt={running.startedAt}
                        label={running.label}
                        copy={BACKUP_WRITE_PROGRESS_COPY}
                      />
                    </View>
                  ) : null
                ) : canSaveNow ? null : (
                  <Text style={typography.caption}>{t("modal.backup.backup_now_blocked")}</Text>
                )}
              </View>
              {running ? (
                <JobStopButton
                  size="sm"
                  key={saveJob?.id}
                  cancel={saveJob?.queued}
                  stoppingSince={running.stoppingSince}
                  stoppable={running.progress?.stoppable ?? true}
                  onStop={running.onStop}
                />
              ) : (
                <Button
                  label={t("modal.backup.backup_now")}
                  variant="secondary"
                  size="sm"
                  disabled={!canSaveNow || isBusy || deleteTargets !== null}
                  onPress={onSaveNow}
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

          {sections.length === 0 ? (
            <Text style={[typography.caption, styles.empty]}>{t("modal.backup.empty")}</Text>
          ) : null}
          {sections.map((section) => {
            // A backup a delete in the queue covers is not chosen again.
            const choosable = section.keys.filter((key) => !covered.has(key));
            return (
              <BackupSection
                key={section.id}
                section={section}
                selection={backupSectionSelection(choosable, selected)}
                onToggleSection={
                  selectable && choosable.length > 0 ? () => toggleSection(choosable) : undefined
                }
                dateFormat={dateFormat}
                selected={selected}
                selectionDisabled={deleteTargets !== null || moving !== null}
                movingKey={moveStepRowKey ?? runningMoveRowKey}
                workOn={workOn}
                covered={covered}
                deleteAllowed={deleteAllowed}
                rowPanel={(key) => rowMovePanel(key) ?? rowExportPanel(key)}
                canMove={(key) => canMove([key])}
                onMove={(key) => {
                  setRenaming(null);
                  setMoveStep({ keys: [key], batch: false });
                }}
                onToggleSelected={selectable ? toggleSelected : undefined}
                onExport={(key) => exportStep.begin([key])}
                onDelete={(key) => beginDelete([key])}
                onCreateVaultFromBackup={onCreateVaultFromBackup}
                onSave={handleSave}
                renaming={renaming}
                busy={isBusy}
                onRenameStart={setRenaming}
                onRenameCancel={() => setRenaming(null)}
                onRename={handleRename}
                onRetry={() => void resetBackups().catch(() => undefined)}
                onForget={handleForget}
              />
            );
          })}
        </View>
      )}

      {deleteTargets !== null ? (
        <RevealedView style={[styles.confirmCard, { backgroundColor: colors.surfaceContainer }]}>
          <Text style={typography.bodyMuted}>
            {deleteCount === 1
              ? t("modal.backup.delete_list_one", { name: unbrokenName(deleteTargets[0]) })
              : t("modal.backup.delete_list", {
                  count: String(deleteCount),
                  names: deleteTargets.map(unbrokenName).join(", "),
                })}
          </Text>
          <Text style={typography.bodyMuted}>
            {t("modal.delete_mode.in_use", {
              mode: t(DELETE_MODE_I18N[overwrite].title),
            })}
          </Text>
          <Text style={typography.bodyMuted}>{t("modal.backup.delete_confirm")}</Text>
          <Text style={typography.mono}>{backupDeleteConfirmPhrase(vault.id, deleteCount)}</Text>
          <ThemedInput
            value={confirmText}
            onChangeText={setConfirmText}
            accessibilityLabel={t("modal.backup.delete_confirm")}
            autoCorrect={false}
            autoCapitalize="none"
            importantForAutofill="no"
          />
          <ModalFooterActions layout="dialog">
            <Button label={t("action.cancel")} variant="ghost" size="sm" onPress={cancelDelete} />
            <Button
              label={t("action.delete")}
              variant="danger"
              size="sm"
              disabled={!canConfirmDelete || isBusy}
              onPress={handleConfirmDelete}
            />
          </ModalFooterActions>
        </RevealedView>
      ) : null}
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

/**
 * A backup's file name with non-breaking hyphens, so a line never ends inside
 * it: the name moves to the next line whole.
 */
function unbrokenName(key: string): string {
  return fileNameOfPath(key).replaceAll("-", "\u2011");
}

interface BackupSectionProps {
  section: BackupListSection;
  selection: BackupSectionSelection;
  /** Absent while there is a single backup: row actions cover it. */
  onToggleSection?: () => void;
  dateFormat: DateFormat;
  selected: Set<string>;
  selectionDisabled: boolean;
  /** The running export or move of a backup: nothing else changes it until that ends. */
  workOn: (key: string) => BackupWork | null;
  /** The backups a delete in the queue covers, running or waiting. */
  covered: ReadonlyMap<string, QueuedBackupState>;
  /** Deleting backups is allowed now. */
  deleteAllowed: boolean;
  /** The backup whose Move, chosen or running, sits under its row. */
  movingKey: string | null;
  /** Grows the row: its Move panel, its folder step, or its running export. */
  rowPanel: (key: string) => ReactNode;
  onToggleSelected?: (key: string) => void;
  /** A configured folder can take this backup. */
  canMove: (key: string) => boolean;
  onMove: (key: string) => void;
  onExport: (key: string) => void;
  onDelete: (key: string) => void;
  onCreateVaultFromBackup?: (backup: VaultBackupEntry) => void;
  onSave?: (key: string) => void;
  /** The backup whose name is being edited. */
  renaming: string | null;
  busy: boolean;
  onRenameStart: (key: string) => void;
  onRenameCancel: () => void;
  onRename: (key: string, name: string) => void;
  /** Check every folder again. */
  onRetry: () => void;
  /** Stop listing a folder that cannot be reached. */
  onForget: (folder: string) => void;
}

const SECTION_TITLE_KEYS: Record<BackupSectionKind, I18nKey> = {
  default: "modal.backup.group.default",
  in_use: "modal.backup.group.in_use",
  other: "modal.backup.group.other",
};

/**
 * Every backup in one folder as a collapsible card like the settings
 * sections: its Saves, then its rotating backups, then the zips whose delete
 * started there, with one select-all for the backups no delete covers. A
 * folder Upriv no longer writes to is dimmed; one that cannot be reached
 * shows why, with Retry and Forget.
 */
function BackupSection({
  section,
  selection,
  onToggleSection,
  dateFormat,
  selected,
  selectionDisabled,
  workOn,
  covered,
  deleteAllowed,
  movingKey,
  rowPanel,
  onToggleSelected,
  canMove,
  onMove,
  onExport,
  onDelete,
  onCreateVaultFromBackup,
  onSave,
  renaming,
  busy,
  onRenameStart,
  onRenameCancel,
  onRename,
  onRetry,
  onForget,
}: BackupSectionProps) {
  const { t } = useTranslation();
  const deviceRegistry = useDeviceRegistry();
  const { colors, typography } = useTheme();
  const title = t(SECTION_TITLE_KEYS[section.kind]);
  const reachable = section.status === "ok";
  return (
    <SettingsAccordionSection
      title={title}
      titleBadge={section.inUse ? <ListBadge kind="in_use" /> : null}
      defaultOpen
      aside={
        <>
          <Text style={[typography.caption, { color: colors.onSurfaceVariant }]}>
            {section.keys.length}
          </Text>
          {onToggleSection ? (
            <Checkbox
              checked={selection === "all"}
              indeterminate={selection === "some"}
              disabled={selectionDisabled}
              onChange={onToggleSection}
              label={t("modal.backup.select_section", { section: title })}
            />
          ) : null}
        </>
      }
    >
      {section.folder ? (
        <View style={styles.folderRow}>
          <Text
            style={[typography.mono, styles.folderPath, { color: colors.onSurfaceVariant }]}
            numberOfLines={1}
            ellipsizeMode="head"
          >
            {shownPath(section.folder)}
          </Text>
          {reachable ? <RevealPathButton path={section.folder} /> : null}
        </View>
      ) : null}
      {section.device ? (
        <Text style={typography.caption}>
          {t("modal.backup.folder.written_by", {
            device: deviceName(section.device.id, section.device.system, deviceRegistry, t),
          })}
        </Text>
      ) : null}
      {section.kind === "other" ? (
        <Text style={typography.caption}>{t("modal.backup.folder.not_in_use")}</Text>
      ) : null}
      {section.tooNewCount > 0 ? (
        <Text style={typography.caption}>
          {section.tooNewCount === 1
            ? t("modal.backup.too_new_one")
            : t("modal.backup.too_new", { count: section.tooNewCount })}
        </Text>
      ) : null}
      {section.unreadableCount > 0 ? (
        <Text style={typography.caption}>
          {section.unreadableCount === 1
            ? t("modal.backup.unreadable_one")
            : t("modal.backup.unreadable", { count: section.unreadableCount })}
        </Text>
      ) : null}
      {reachable ? null : (
        <View style={[styles.folderProblem, { borderColor: colors.outlineVariant }]}>
          <Text
            accessibilityRole="alert"
            style={[typography.body, { color: colors.onErrorContainer }]}
          >
            {t(`folder_list.status.${section.status}`)}
            {section.device &&
            section.folder &&
            accountMarker(section.device.system, section.folder)
              ? " " +
                t(
                  accountMarker(section.device.system, section.folder) === "media"
                    ? "folder_list.media_hint"
                    : "folder_list.home_hint",
                ) +
                " " +
                t("folder_list.retry_original")
              : null}
          </Text>
          <Text style={typography.caption}>{t("modal.backup.folder.forget_hint")}</Text>
          <ModalFooterActions layout="dialog">
            <Button
              label={t("modal.backup.folder.forget")}
              variant="ghost"
              size="sm"
              disabled={busy}
              onPress={() => onForget(section.id)}
            />
            <Button
              label={t("action.retry")}
              variant="secondary"
              size="sm"
              disabled={busy}
              onPress={onRetry}
            />
          </ModalFooterActions>
        </View>
      )}
      <View style={section.kind === "other" ? styles.notInUse : undefined}>
        {section.groups.map((group) => (
          <View key={group.saved ? "saves" : "rotating"} style={styles.tier}>
            <View>
              <Text style={[typography.body, { fontWeight: "500" }]}>
                {t(group.saved ? "modal.backup.section.saves" : "modal.backup.section.rotating")}
              </Text>
              <Text style={[typography.caption, styles.sectionHelp]}>
                {t(
                  group.saved
                    ? "modal.backup.section.saves_help"
                    : "modal.backup.section.rotating_help",
                )}
              </Text>
            </View>
            <View style={styles.sectionList}>
              {group.entries.map((entry) => {
                const key = entry.key;
                return (
                  <BackupRow
                    key={key}
                    entry={entry}
                    dateFormat={dateFormat}
                    checked={Boolean(onToggleSelected) && selected.has(key)}
                    selectionDisabled={selectionDisabled}
                    work={workOn(key)}
                    queued={covered.get(key) ?? null}
                    deleteAllowed={deleteAllowed}
                    folderReachable={reachable}
                    moveOpen={movingKey === key}
                    panel={rowPanel(key)}
                    onToggleSelected={onToggleSelected ? () => onToggleSelected(key) : undefined}
                    movable={canMove(key)}
                    onMove={() => onMove(key)}
                    onExport={() => onExport(key)}
                    onDelete={() => onDelete(key)}
                    onCreateVaultFromBackup={
                      onCreateVaultFromBackup ? () => onCreateVaultFromBackup(entry) : undefined
                    }
                    onSave={onSave && !group.saved ? () => onSave(key) : undefined}
                    renameOpen={renaming === key}
                    busy={busy}
                    onRenameStart={() => onRenameStart(key)}
                    onRenameCancel={onRenameCancel}
                    onRename={(name) => onRename(key, name)}
                  />
                );
              })}
            </View>
          </View>
        ))}
        {section.deleting.length > 0 ? (
          <View style={styles.sectionList}>
            {section.deleting.map((zip) => (
              <BackupDeletingRow
                key={zip.key}
                zip={zip}
                state={covered.get(zip.key) ?? "unfinished"}
              />
            ))}
          </View>
        ) : null}
      </View>
    </SettingsAccordionSection>
  );
}

const DELETING_STATE_I18N: Record<QueuedBackupState | "unfinished", I18nKey> = {
  running: "vault.status.deleting",
  waiting: "vault.status.queued",
  unfinished: "vault.status.delete_unfinished",
};

/**
 * A zip whose delete started, set aside under its own name: muted, with no
 * action of its own. A delete in the queue covers it, or the notice at the
 * top of the list finishes it.
 */
function BackupDeletingRow({
  zip,
  state,
}: {
  zip: VaultBackupDeleting;
  state: QueuedBackupState | "unfinished";
}) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  const detail =
    zip.sizeBytes > 0
      ? `${t(DELETING_STATE_I18N[state])} · ${formatBytes(zip.sizeBytes)}`
      : t(DELETING_STATE_I18N[state]);
  return (
    <View
      style={[
        styles.deletingRow,
        { backgroundColor: colorAlpha(colors.surfaceContainerHigh, 0.5) },
      ]}
    >
      <Icon name="trash" size={18} color={colors.onSurfaceVariant} />
      <View style={styles.deletingText}>
        <Text
          numberOfLines={1}
          style={zip.name ? [typography.body, { fontWeight: "500" }] : typography.mono}
        >
          {zip.name || zip.fileName}
        </Text>
        <Text style={typography.caption}>{detail}</Text>
      </View>
    </View>
  );
}

interface BackupSelectionBarProps {
  selectedCount: number;
  /** Selected rotating backups that "Save" would pin. */
  saveCount: number;
  saveDisabled: boolean;
  onSaveSelected: () => void;
  moveDisabled: boolean;
  onMove: () => void;
  exportDisabled: boolean;
  onExport: () => void;
  deleteDisabled: boolean;
  onDeleteSelected: () => void;
}

/** What to do with the backups chosen in any section. Shown only while some are. */
function BackupSelectionBar({
  selectedCount,
  saveCount,
  saveDisabled,
  onSaveSelected,
  moveDisabled,
  onMove,
  exportDisabled,
  onExport,
  deleteDisabled,
  onDeleteSelected,
}: BackupSelectionBarProps) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();

  return (
    <View style={[styles.selectionBar, { backgroundColor: colors.surfaceContainer }]}>
      <Text style={[typography.body, styles.selectedCount]} accessibilityRole="text">
        {t("modal.backup.selected_count", { count: String(selectedCount) })}
      </Text>
      <View style={styles.selectionActions}>
        {saveCount > 0 ? (
          <Button
            variant="secondary"
            size="sm"
            disabled={saveDisabled}
            label={t("modal.backup.save")}
            onPress={onSaveSelected}
          />
        ) : null}
        <IconButton
          label={t("modal.backup.move_selected")}
          icon="folder"
          size={18}
          tone="muted"
          disabled={moveDisabled}
          onPress={onMove}
        />
        <IconButton
          label={t("modal.backup.export_selected")}
          icon="download"
          size={18}
          tone="muted"
          disabled={exportDisabled}
          onPress={onExport}
        />
        <IconButton
          label={t("modal.backup.delete_selected")}
          icon="trash"
          size={18}
          tone="muted"
          disabled={deleteDisabled}
          onPress={onDeleteSelected}
        />
      </View>
    </View>
  );
}

interface BackupRowProps {
  entry: VaultBackupEntry;
  dateFormat: DateFormat;
  checked: boolean;
  selectionDisabled: boolean;
  /** The running export or move of this backup: nothing else changes it until that ends. */
  work: BackupWork | null;
  /** A delete in the queue covers this backup: it is deleting or waits, and nothing else touches it. */
  queued: QueuedBackupState | null;
  /** Deleting backups is allowed now. */
  deleteAllowed: boolean;
  /** Its folder answers, so Open folder can show it. */
  folderReachable: boolean;
  /** The panel under the row is its Move. */
  moveOpen: boolean;
  /** Under the row: this backup's Move, folder step, or running export. */
  panel: ReactNode;
  /** Omitted when the list has a single entry: no checkbox. */
  onToggleSelected?: () => void;
  /** A configured folder can take it; without one, Move is disabled. */
  movable: boolean;
  onMove: () => void;
  onExport: () => void;
  onDelete: () => void;
  onCreateVaultFromBackup?: () => void;
  onSave?: () => void;
  /** The name editor is open under the row. */
  renameOpen: boolean;
  busy: boolean;
  onRenameStart: () => void;
  onRenameCancel: () => void;
  onRename: (name: string) => void;
}

/**
 * One backup on one line, its name truncated (desktop `BackupRow` parity):
 * its actions in one ⋯ menu (Create vault, Rename, Move, Export, Open folder,
 * Delete), then Save at the end of a rotating backup's row. Open folder opens
 * the folder the zip is in: the Files app would open the zip itself in a
 * viewer.
 */
function BackupRow({
  entry,
  dateFormat,
  checked,
  selectionDisabled,
  work,
  queued,
  deleteAllowed,
  folderReachable,
  moveOpen,
  panel,
  onToggleSelected,
  movable,
  onMove,
  onExport,
  onDelete,
  onCreateVaultFromBackup,
  onSave,
  renameOpen,
  busy,
  onRenameStart,
  onRenameCancel,
  onRename,
}: BackupRowProps) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  const reveal = useRevealFolder();
  const title = entry.name || entry.fileName;
  const folder = folderReachable
    ? reveal.locate(entry.path.slice(0, entry.path.lastIndexOf("/")))
    : null;
  const deleting = queued !== null;
  const held = selectionDisabled || work !== null || deleting;
  const titleStyle = entry.name
    ? [typography.body, { fontWeight: "500" as const }]
    : typography.mono;
  const items: DropdownMenuItem[] = [
    ...(onCreateVaultFromBackup
      ? [
          {
            id: "create",
            icon: "add" as const,
            label: t("action.create_vault_from_backup"),
            disabled: selectionDisabled || deleting || work === "move",
            onSelect: onCreateVaultFromBackup,
          },
        ]
      : []),
    {
      id: "rename",
      icon: "pencil",
      label: t("modal.backup.rename"),
      checked: renameOpen,
      disabled: held,
      onSelect: renameOpen ? onRenameCancel : onRenameStart,
    },
    {
      id: "move",
      icon: "folder",
      label: t("modal.backup.move"),
      checked: moveOpen,
      disabled: held || !movable,
      onSelect: onMove,
    },
    {
      id: "export",
      icon: "download",
      label: t("modal.backup.export"),
      checked: !moveOpen && Boolean(panel),
      disabled: held,
      onSelect: onExport,
    },
    ...(folder
      ? [
          {
            id: "open",
            icon: "file-manager" as const,
            label: t("action.open_folder"),
            onSelect: () => reveal.open(folder),
          },
        ]
      : []),
    {
      id: "delete",
      icon: "trash",
      label: t("action.delete"),
      danger: true,
      more: true,
      disabled: held || !deleteAllowed,
      onSelect: onDelete,
    },
  ];

  return (
    <View
      style={[
        styles.row,
        {
          backgroundColor: colors.surfaceContainerHigh,
          borderColor: checked ? colorAlpha(colors.accent, 0.4) : "transparent",
        },
      ]}
    >
      <View
        style={[styles.rowMain, { opacity: selectionDisabled || deleting ? 0.6 : 1 }]}
        pointerEvents={selectionDisabled ? "none" : "auto"}
      >
        <View style={styles.rowHead}>
          {onToggleSelected ? (
            <Checkbox
              checked={checked && !deleting}
              disabled={selectionDisabled || deleting}
              onChange={onToggleSelected}
              label={title}
            />
          ) : null}
          <View style={[styles.rowIcon, { backgroundColor: colors.surfaceContainerHighest }]}>
            <Icon name="archive" size={18} color={colors.onSurfaceVariant} />
          </View>
          <Pressable
            style={styles.rowCopy}
            onPress={onToggleSelected}
            disabled={selectionDisabled || deleting || !onToggleSelected}
          >
            <View style={styles.rowTitleRow}>
              <Text
                style={[titleStyle, styles.rowTitle, { color: colors.onSurface }]}
                numberOfLines={1}
                ellipsizeMode="middle"
              >
                {title}
              </Text>
              {entry.saved ? (
                <View style={[styles.badge, { backgroundColor: colorAlpha(colors.accent, 0.15) }]}>
                  <Text style={[styles.badgeText, { color: colors.onSurface }]}>
                    {t("modal.backup.saved_badge")}
                  </Text>
                </View>
              ) : null}
            </View>
            <Text style={typography.caption}>
              {formatIsoDate(entry.createdAt, dateFormat)}
              <Text> · </Text>
              <Text style={typography.mono}>{formatBytes(entry.sizeBytes)}</Text>
              {entry.vaultId ? (
                <>
                  <Text> · </Text>
                  <Text style={typography.mono}>{entry.vaultId}</Text>
                </>
              ) : null}
            </Text>
            {entry.weakerUnlock ? (
              <Text style={[typography.caption, { color: colors.vaultStatusRecovery }]}>
                {t("modal.backup.weaker_unlock")}
              </Text>
            ) : entry.strongerUnlock ? (
              <Text style={typography.caption}>{t("modal.backup.stronger_unlock")}</Text>
            ) : null}
            {entry.differentPassword ? (
              <Text style={typography.caption}>{t("modal.backup.different_password")}</Text>
            ) : null}
            {entry.onRecord ? null : (
              <Text style={typography.caption}>{t("modal.backup.not_on_record")}</Text>
            )}
            {queued ? (
              <Text style={typography.caption}>{t(DELETING_STATE_I18N[queued])}</Text>
            ) : null}
          </Pressable>
        </View>
        <View style={styles.rowActions}>
          <DropdownMenu
            label={title}
            align="right"
            minWidth={220}
            trigger={
              <IconButton
                label={t("action.row_options", { name: title })}
                icon="more-horizontal"
                size={18}
                tone="muted"
              />
            }
            items={items}
          />
          {onSave ? (
            <Button
              variant="secondary"
              size="sm"
              disabled={held}
              label={t("modal.backup.save")}
              onPress={onSave}
            />
          ) : null}
        </View>
      </View>
      {reveal.toast}
      {renameOpen ? (
        <RevealedView style={styles.rowPanel}>
          <BackupRenameEditor
            initial={entry.name}
            room={entry.nameRoom}
            busy={busy}
            onSave={onRename}
            onCancel={onRenameCancel}
          />
        </RevealedView>
      ) : null}
      {panel ? <RevealedView style={styles.rowPanel}>{panel}</RevealedView> : null}
    </View>
  );
}

/**
 * A backup's name: naming it pins it, an empty name takes the name away. The
 * field stops taking characters where the name would not fit its file name
 * (`fitBackupName`).
 */
function BackupRenameEditor({
  initial,
  room,
  busy,
  onSave,
  onCancel,
}: {
  initial: string;
  room: BackupNameRoom | null;
  busy: boolean;
  onSave: (name: string) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const { typography } = useTheme();
  const [name, setName] = useState(initial);
  const unchanged = name.trim() === initial;
  const canSave = !unchanged && !busy;
  const max = backupNameMaxChars(room);
  return (
    <View style={styles.renameEditor}>
      <ThemedInput
        value={name}
        autoFocus
        accessibilityLabel={t("modal.backup.rename_label")}
        placeholder={t("modal.backup.rename_label")}
        onChangeText={(text) => setName(fitBackupName(name, text, room))}
        onSubmitEditing={() => {
          if (canSave) onSave(name);
        }}
      />
      <Text style={typography.caption}>
        {max > 0
          ? t("modal.backup.rename_hint", { max: String(max) })
          : t("modal.backup.rename_no_room")}
      </Text>
      <ModalFooterActions layout="dialog">
        <Button label={t("action.cancel")} variant="ghost" size="sm" onPress={onCancel} />
        <Button
          label={t("modal.backup.rename_save")}
          variant="secondary"
          size="sm"
          disabled={!canSave}
          onPress={() => onSave(name)}
        />
      </ModalFooterActions>
    </View>
  );
}

const styles = StyleSheet.create({
  hint: { marginBottom: spacing.md },
  saveRow: { flexDirection: "row", alignItems: "center", gap: spacing.md },
  saveStatus: { flex: 1, minWidth: 0 },
  saveRunning: { gap: spacing.xs },
  list: { gap: spacing.md },
  empty: { textAlign: "center", paddingVertical: 40, fontSize: 14 },
  footer: { gap: spacing.sm },
  selectionBar: {
    minHeight: 48,
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: spacing.sm,
    borderRadius: radii.md,
    paddingLeft: spacing.lg,
    paddingRight: spacing.sm,
    paddingVertical: spacing.xs,
  },
  selectedCount: { flex: 1, minWidth: 0 },
  selectionActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.xs,
  },
  listPanel: {
    borderRadius: radii.md,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  folderRow: { flexDirection: "row", alignItems: "center", gap: spacing.xs },
  folderPath: { flex: 1, minWidth: 0, fontSize: 11 },
  folderProblem: {
    borderWidth: 1,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    gap: spacing.xs,
  },
  notInUse: { opacity: 0.75 },
  renameEditor: { gap: spacing.sm },
  tier: { gap: spacing.sm },
  sectionHelp: { marginTop: 2, lineHeight: 18 },
  sectionList: { gap: spacing.sm },
  row: {
    borderRadius: radii.md,
    borderWidth: 1,
  },
  rowMain: {
    minHeight: 56,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
    paddingVertical: spacing.md,
    paddingLeft: spacing.lg,
    paddingRight: spacing.sm,
  },
  rowHead: {
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
  },
  rowPanel: {
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.md,
  },
  rowIcon: {
    width: 40,
    height: 40,
    borderRadius: radii.full,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  rowCopy: { flex: 1, minWidth: 0, gap: spacing.xs },
  rowTitleRow: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
  rowTitle: { flexShrink: 1 },
  badge: {
    flexShrink: 0,
    borderRadius: radii.xs,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  badgeText: {
    fontSize: 10,
    fontWeight: "500",
    textTransform: "uppercase",
    letterSpacing: 0.4,
  },
  rowActions: {
    flexDirection: "row",
    alignItems: "center",
    flexShrink: 0,
    gap: spacing.xs,
    marginLeft: "auto",
  },
  deletingRow: {
    minHeight: 56,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
    borderRadius: radii.md,
    paddingVertical: spacing.md,
    paddingHorizontal: spacing.lg,
    opacity: 0.6,
  },
  deletingText: { flex: 1, minWidth: 0, gap: spacing.xs },
  notice: {
    borderWidth: 1,
    borderRadius: radii.md,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    gap: spacing.sm,
  },
  confirmCard: {
    marginTop: spacing.lg,
    borderRadius: radii.md,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.lg,
    gap: spacing.sm,
  },
});
