import { type ReactNode, useEffect, useId, useMemo, useState } from "react";
import { useBackupService } from "@/platform/services";
import { ListBadge } from "@/components/folder-list";
import { Icon } from "@/components/icons";
import { CopyPathButton } from "@/components/CopyPathButton";
import { RevealPathButton, useRevealFolder } from "@/components/RevealPathButton";
import {
  Button,
  DropdownMenu,
  rowMenuEvents,
  IconButton,
  JobProgressBar,
  JobStopButton,
  Modal,
  PathLine,
  Toast,
  type DropdownMenuItem,
} from "@/components/ui";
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
  formatBytes,
  fileNameOfPath,
  fitBackupName,
  formatIsoDate,
  type DateFormat,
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
import type { I18nKey } from "@/i18n";
import { useTranslation } from "@/i18n";
import { useErrorToast } from "@/hooks/useErrorToast";
import type { ExportFolder } from "@/hooks/useExportFolder";
import { useRevealWhen } from "@/hooks/useRevealWhen";
import { DeleteNowModal } from "@/components/DeleteNowModal";
import { VaultSettingsSection, settingsControlClass } from "@/components/settings";
import {
  useDeviceRegistry,
  useBackupExportStep,
  useVaultBackups,
  type BackupExportJob,
  type BackupMoveJob,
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

const backupCheckboxClass =
  "h-4 w-4 shrink-0 rounded border-outline-variant/50 bg-surface-container-high text-accent focus:ring-accent/40";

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
  deleteAllowed,
  deleteQueue,
  onDelete,
  onCancelDelete,
  onDeleteNow,
}: VaultBackupsModalProps) {
  const { dateFormat, t } = useTranslation();
  const { toast, dismiss, show, showError, errorText } = useErrorToast();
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
  const rotatingBackups = useMemo(() => backups.filter((entry) => !entry.saved), [backups]);
  const sections = useMemo(() => backupListSections({ sections: folders }), [folders]);
  /** The backup whose name is being edited. */
  const [renaming, setRenaming] = useState<string | null>(null);

  const [moveStep, setMoveStep] = useState<{ keys: string[]; batch: boolean } | null>(null);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [deleteTargets, setDeleteTargets] = useState<string[] | null>(null);
  const [confirmText, setConfirmText] = useState("");
  /** Delete now waiting for its window: of the running delete, or of the unfinished ones. */
  const [deleteNowFor, setDeleteNowFor] = useState<{ jobId: string } | "unfinished" | null>(null);
  const confirmInputId = useId();
  const confirmRef = useRevealWhen<HTMLDivElement>(deleteTargets !== null);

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
      show(t("toast.backup_delete_failed"));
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

  const handleSave = (key: string) => {
    void save([key]).catch((err: unknown) => {
      showError(err, "toast.backup_save_failed");
    });
  };

  const handleRename = (key: string, name: string) => {
    void renameBackup(key, name.trim())
      .then(() => setRenaming(null))
      .catch((err: unknown) => {
        showError(err, "toast.backup_rename_failed");
      });
  };

  const handleForget = (folder: string) => {
    void forgetFolder(folder).catch((err: unknown) => {
      showError(err, "toast.backup_forget_failed");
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
            showError(err, "toast.backup_save_failed");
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
                      variant="danger"
                      size="sm"
                      onClick={() => setDeleteNowFor({ jobId: runningDelete.id })}
                    >
                      {t("action.delete_now")}
                    </Button>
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
            <Button variant="secondary" size="sm" onClick={() => onCancelDelete(item.id)}>
              {t("action.cancel")}
            </Button>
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
      <div className="space-y-3">
        {listExportPanel ? (
          <div className="rounded-xl bg-surface-container px-4 py-3">{listExportPanel}</div>
        ) : null}
        {deletePanels.map(({ id, panel }) => (
          <div key={id} className="rounded-xl bg-surface-container px-4 py-3">
            {panel}
          </div>
        ))}
        {selectionBar}
        {listMovePanel ? (
          <div className="rounded-xl bg-surface-container px-4 py-3">{listMovePanel}</div>
        ) : null}
      </div>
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
      bodyScroll={false}
      footer={footer}
    >
      <p className="mb-4 text-sm text-on-surface-variant">{t("modal.backup.hint")}</p>

      {isLoading ? (
        <p className="py-10 text-center font-mono text-sm text-on-surface-variant">
          {t("modal.backup.loading")}
        </p>
      ) : error ? (
        <p className="py-10 text-center text-sm text-on-error-container">
          {errorText(error, "modal.backup.load_failed")}
        </p>
      ) : (
        <>
          {/* The one scroller: the hint stays put above it. */}
          <div className="modal-scroll-pane min-h-0 flex-1 space-y-3 overflow-y-auto pr-0.5">
            <div className="space-y-1.5">
              <div className="flex items-center gap-3">
                <div className="min-w-0 flex-1 space-y-1.5">
                  {running ? (
                    // Stop counts its own wait; the bar shows the zip until then.
                    running.stoppingSince === null ? (
                      <JobProgressBar
                        progress={running.progress}
                        startedAt={running.startedAt}
                        label={running.label}
                        copy={BACKUP_WRITE_PROGRESS_COPY}
                      />
                    ) : null
                  ) : canSaveNow ? null : (
                    <p className="text-xs text-on-surface-variant">
                      {t("modal.backup.backup_now_blocked")}
                    </p>
                  )}
                </div>
                {running ? (
                  <span className="shrink-0">
                    <JobStopButton
                      size="sm"
                      key={saveJob?.id}
                      cancel={saveJob?.queued}
                      stoppingSince={running.stoppingSince}
                      stoppable={running.progress?.stoppable ?? true}
                      onStop={running.onStop}
                    />
                  </span>
                ) : (
                  <Button
                    variant="secondary"
                    size="sm"
                    className="shrink-0"
                    disabled={!canSaveNow || isBusy || deleteTargets !== null}
                    onClick={onSaveNow}
                  >
                    {t("modal.backup.backup_now")}
                  </Button>
                )}
              </div>
              {running?.hint ? (
                <p className="text-xs leading-relaxed text-on-surface-variant">{running.hint}</p>
              ) : null}
              {!deleteAllowed && deleteLockedKey ? (
                <p className="text-xs text-on-surface-variant">{t(deleteLockedKey)}</p>
              ) : null}
            </div>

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
              <p className="rounded-xl bg-surface-container px-4 py-6 text-center text-xs text-on-surface-variant">
                {t("modal.backup.empty")}
              </p>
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

            {/* Under the list, in the scroller, so its buttons stay in reach however tall it is. */}
            {deleteTargets !== null ? (
              <div ref={confirmRef} className="space-y-3 rounded-xl bg-surface-container px-4 py-4">
                <DeleteTargetsSentence targets={deleteTargets} />
                <p className="text-sm leading-relaxed text-on-surface-variant">
                  {t("modal.delete_mode.in_use", {
                    mode: t(DELETE_MODE_I18N[overwrite].title),
                  })}
                </p>
                <label htmlFor={confirmInputId} className="block text-sm text-on-surface-variant">
                  {t("modal.backup.delete_confirm")}
                </label>
                <p className="font-mono text-xs text-on-surface-variant">
                  {backupDeleteConfirmPhrase(vault.id, deleteCount)}
                </p>
                <input
                  id={confirmInputId}
                  type="text"
                  value={confirmText}
                  onChange={(event) => setConfirmText(event.target.value)}
                  autoComplete="off"
                  spellCheck={false}
                  className={settingsControlClass}
                />
                <div className="flex justify-end gap-2">
                  <Button variant="ghost" size="sm" onClick={cancelDelete}>
                    {t("action.cancel")}
                  </Button>
                  <Button
                    variant="danger"
                    size="sm"
                    disabled={!canConfirmDelete || isBusy}
                    onClick={handleConfirmDelete}
                  >
                    {t("action.delete")}
                  </Button>
                </div>
              </div>
            ) : null}
          </div>
        </>
      )}
      <Toast toast={toast} onDismiss={dismiss} />
      {/* Its own portal, stacked above this window. */}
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
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-xl border border-vault-recovery/40 bg-surface-container px-4 py-3">
      <p className="min-w-0 flex-1 text-sm text-on-surface" role="status">
        {count === 1
          ? t("modal.backup.unfinished_notice_one")
          : t("modal.backup.unfinished_notice", { count: String(count) })}
      </p>
      <div className="flex shrink-0 gap-2">
        {deleteNowOffered ? (
          <Button variant="ghost" size="sm" disabled={disabled} onClick={onDeleteNow}>
            {t("action.delete_now")}
          </Button>
        ) : null}
        <Button variant="danger" size="sm" disabled={disabled} onClick={onContinue}>
          {t("action.continue_delete")}
        </Button>
      </div>
    </div>
  );
}

/** Stands in for the names in the translated sentence, so each name can be its own span. */
const NAMES_SLOT = "\u0000";

/**
 * "These 2 backups will be deleted: a.zip, b.zip." A name moves to the next
 * line whole rather than breaking at its hyphen.
 */
function DeleteTargetsSentence({ targets }: { targets: readonly string[] }) {
  const { t } = useTranslation();
  const sentence =
    targets.length === 1
      ? t("modal.backup.delete_list_one", { name: NAMES_SLOT })
      : t("modal.backup.delete_list", { count: String(targets.length), names: NAMES_SLOT });
  const [before, after = ""] = sentence.split(NAMES_SLOT);
  return (
    <p className="max-h-32 overflow-y-auto text-sm text-on-surface-variant">
      {before}
      {targets.map((key, index) => (
        <span key={key}>
          {index > 0 ? ", " : null}
          <span className="inline-block max-w-full break-all">{fileNameOfPath(key)}</span>
        </span>
      ))}
      {after}
    </p>
  );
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
 * Every backup in one folder, as a collapsible card like the settings
 * sections: its Saves, then its rotating backups, then the zips whose delete
 * started there. Its box selects or clears every backup in the folder that no
 * delete covers. A folder Upriv no longer writes to is greyed; one that cannot
 * be reached shows why, with Retry and Forget.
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
  const title = t(SECTION_TITLE_KEYS[section.kind]);
  const reachable = section.status === "ok";
  const selectLabel = t("modal.backup.select_section", { section: title });
  return (
    <VaultSettingsSection
      title={title}
      titleBadge={section.inUse ? <ListBadge kind="in_use" /> : null}
      defaultOpen
      aside={
        <>
          <span className="text-xs tabular-nums text-on-surface-variant" aria-hidden>
            {section.keys.length}
          </span>
          {onToggleSection ? (
            <input
              type="checkbox"
              aria-label={selectLabel}
              title={selectLabel}
              checked={selection === "all"}
              ref={(node) => {
                if (node) node.indeterminate = selection === "some";
              }}
              disabled={selectionDisabled}
              onChange={onToggleSection}
              className={[backupCheckboxClass, "disabled:opacity-40"].join(" ")}
            />
          ) : null}
        </>
      }
    >
      {section.folder ? (
        <div className="flex min-w-0 items-center gap-0.5">
          <PathLine
            path={section.folder}
            className="min-w-0 flex-1 font-mono text-[11px] text-on-surface-variant"
          />
          <CopyPathButton path={section.folder} row />
          {reachable ? <RevealPathButton path={section.folder} row /> : null}
        </div>
      ) : null}
      {section.device ? (
        <p className="mt-0.5 text-xs text-on-surface-variant">
          {t("modal.backup.folder.written_by", {
            device: deviceName(section.device.id, section.device.system, deviceRegistry, t),
          })}
        </p>
      ) : null}
      {section.kind === "other" ? (
        <p className="mt-1 text-xs leading-relaxed text-on-surface-variant">
          {t("modal.backup.folder.not_in_use")}
        </p>
      ) : null}
      {section.tooNewCount > 0 ? (
        <p className="mt-1 text-xs leading-relaxed text-on-surface-variant">
          {section.tooNewCount === 1
            ? t("modal.backup.too_new_one")
            : t("modal.backup.too_new", { count: section.tooNewCount })}
        </p>
      ) : null}
      {section.unreadableCount > 0 ? (
        <p className="mt-1 text-xs leading-relaxed text-on-surface-variant">
          {section.unreadableCount === 1
            ? t("modal.backup.unreadable_one")
            : t("modal.backup.unreadable", { count: section.unreadableCount })}
        </p>
      ) : null}
      {reachable ? null : (
        <div className="mt-2 rounded-lg border border-outline-variant/30 px-3 py-2">
          <p className="text-sm text-on-error-container" role="alert">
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
          </p>
          <p className="mt-0.5 text-xs text-on-surface-variant">
            {t("modal.backup.folder.forget_hint")}
          </p>
          <div className="mt-2 flex flex-wrap justify-end gap-2">
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => onForget(section.id)}>
              {t("modal.backup.folder.forget")}
            </Button>
            <Button variant="secondary" size="sm" disabled={busy} onClick={onRetry}>
              {t("action.retry")}
            </Button>
          </div>
        </div>
      )}
      <div className={["mt-2 space-y-4", section.kind === "other" ? "opacity-75" : ""].join(" ")}>
        {section.groups.map((group) => (
          <div key={group.saved ? "saves" : "rotating"} className="space-y-2">
            <div className="min-w-0">
              <h4 className="text-sm font-medium text-on-surface">
                {t(group.saved ? "modal.backup.section.saves" : "modal.backup.section.rotating")}
              </h4>
              <p className="mt-0.5 text-xs leading-relaxed text-on-surface-variant">
                {t(
                  group.saved
                    ? "modal.backup.section.saves_help"
                    : "modal.backup.section.rotating_help",
                )}
              </p>
            </div>
            <ul className="space-y-2">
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
            </ul>
          </div>
        ))}
        {section.deleting.length > 0 ? (
          <ul className="space-y-2">
            {section.deleting.map((zip) => (
              <BackupDeletingRow
                key={zip.key}
                zip={zip}
                state={covered.get(zip.key) ?? "unfinished"}
              />
            ))}
          </ul>
        ) : null}
      </div>
    </VaultSettingsSection>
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
  return (
    <li className="flex min-h-14 items-center gap-3 rounded-xl bg-surface-container-high/50 py-3 pl-4 pr-3 opacity-60">
      <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-surface-container-highest text-on-surface-variant">
        <Icon name="trash" size={18} />
      </div>
      <div className="min-w-0 flex-1">
        <p
          title={zip.fileName}
          className={[
            "truncate text-xs text-on-surface sm:text-sm",
            zip.name ? "font-medium" : "font-mono",
          ].join(" ")}
        >
          {zip.name || zip.fileName}
        </p>
        <p className="mt-0.5 text-xs text-on-surface-variant">
          {t(DELETING_STATE_I18N[state])}
          {zip.sizeBytes > 0 ? (
            <>
              <span aria-hidden className="mx-1.5">
                ·
              </span>
              <span className="font-mono">{formatBytes(zip.sizeBytes)}</span>
            </>
          ) : null}
        </p>
      </div>
    </li>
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
  return (
    <div className="flex min-h-12 flex-wrap items-center gap-2 rounded-xl bg-surface-container py-1.5 pl-4 pr-2 sm:flex-nowrap sm:pr-3">
      <span className="min-w-0 flex-1 text-sm tabular-nums text-on-surface" role="status">
        {t("modal.backup.selected_count", { count: String(selectedCount) })}
      </span>
      <div className="flex shrink-0 items-center gap-1">
        {saveCount > 0 ? (
          <Button
            variant="secondary"
            size="sm"
            disabled={saveDisabled}
            className="mr-0.5 h-8 shrink-0 px-2 text-xs sm:px-2.5"
            onClick={onSaveSelected}
          >
            {t("modal.backup.save")}
          </Button>
        ) : null}
        <IconButton
          label={t("modal.backup.move_selected")}
          size="row"
          variant="row-action"
          disabled={moveDisabled}
          onClick={onMove}
        >
          <Icon name="folder" size={18} />
        </IconButton>
        <IconButton
          label={t("modal.backup.export_selected")}
          size="row"
          variant="row-action"
          disabled={exportDisabled}
          className="-mr-1 text-on-surface-variant hover:bg-accent/15 hover:text-accent"
          onClick={onExport}
        >
          <Icon name="download" size={18} />
        </IconButton>
        <IconButton
          label={t("modal.backup.delete_selected")}
          size="row"
          variant="row-action"
          disabled={deleteDisabled}
          className="-mr-1 text-on-surface-variant hover:bg-error-container/20 hover:text-on-error-container"
          onClick={onDeleteSelected}
        >
          <Icon name="trash" size={18} />
        </IconButton>
      </div>
    </div>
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
  /** Its folder answers, so Open folder can show the zip there. */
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
 * One backup on one line, its name truncated: its actions in one ⋯ menu
 * (Create vault, Rename, Move, Export, Open folder, Delete), then Save at the
 * end of a rotating backup's row.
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
  const reveal = useRevealFolder();
  const checkboxId = useId();
  const title = entry.name || entry.fileName;
  const location = folderReachable ? reveal.locate(entry.path) : null;
  const deleting = queued !== null;
  const held = selectionDisabled || work !== null || deleting;
  const items: DropdownMenuItem[] = [
    ...(onCreateVaultFromBackup
      ? [
          {
            id: "create",
            label: t("action.create_vault_from_backup"),
            icon: <Icon name="add" size={16} />,
            disabled: selectionDisabled || deleting || work === "move",
            onSelect: onCreateVaultFromBackup,
          },
        ]
      : []),
    {
      id: "rename",
      label: t("modal.backup.rename"),
      icon: <Icon name="pencil" size={16} />,
      checked: renameOpen,
      disabled: held,
      onSelect: renameOpen ? onRenameCancel : onRenameStart,
    },
    {
      id: "move",
      label: t("modal.backup.move"),
      icon: <Icon name="folder" size={16} />,
      disabled: held || !movable,
      checked: moveOpen,
      onSelect: onMove,
    },
    {
      id: "export",
      label: t("modal.backup.export"),
      checked: !moveOpen && Boolean(panel),
      icon: <Icon name="download" size={16} />,
      disabled: held,
      onSelect: onExport,
    },
    ...(location
      ? [
          {
            id: "open",
            label: t("action.open_folder"),
            icon: <Icon name="file-manager" size={16} />,
            onSelect: () => void reveal.open(location),
          },
        ]
      : []),
    {
      id: "delete",
      label: t("action.delete"),
      icon: <Icon name="trash" size={16} />,
      danger: true,
      more: true,
      disabled: held || !deleteAllowed,
      onSelect: onDelete,
    },
  ];
  const panelRef = useRevealWhen<HTMLDivElement>(Boolean(panel));

  return (
    <li
      {...(selectionDisabled ? {} : rowMenuEvents)}
      className={[
        "rounded-xl border border-transparent transition-colors",
        "bg-surface-container-high/50",
        checked ? "border-accent/40" : "hover:bg-surface-container-high",
      ]
        .filter(Boolean)
        .join(" ")}
    >
      <div
        className={[
          "flex min-h-14 items-center gap-3 py-3 pl-4 pr-2 sm:py-3.5 sm:pl-4 sm:pr-3",
          selectionDisabled ? "pointer-events-none opacity-60" : deleting ? "opacity-60" : "",
        ]
          .filter(Boolean)
          .join(" ")}
      >
        <div className="flex min-w-0 flex-1 items-center gap-3">
          {onToggleSelected ? (
            <input
              id={checkboxId}
              type="checkbox"
              checked={checked && !deleting}
              disabled={selectionDisabled || deleting}
              onChange={onToggleSelected}
              className={[backupCheckboxClass, "disabled:opacity-40"].join(" ")}
            />
          ) : null}
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-surface-container-highest text-on-surface-variant">
            <Icon name="archive" size={18} />
          </div>
          <label
            htmlFor={onToggleSelected ? checkboxId : undefined}
            className={[
              "min-w-0 flex-1 select-none",
              selectionDisabled || !onToggleSelected ? "cursor-default" : "cursor-pointer",
            ].join(" ")}
          >
            <p className="flex min-w-0 items-center gap-2">
              <span
                title={entry.fileName}
                className={[
                  "truncate text-xs text-on-surface sm:text-sm",
                  entry.name ? "font-medium" : "font-mono",
                ].join(" ")}
              >
                {title}
              </span>
              {entry.saved ? (
                <span className="shrink-0 rounded bg-[color-mix(in_srgb,var(--accent)_15%,transparent)] px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-on-surface">
                  {t("modal.backup.saved_badge")}
                </span>
              ) : null}
            </p>
            <p className="mt-0.5 flex min-w-0 items-center text-xs text-on-surface-variant">
              <span className="shrink-0 whitespace-nowrap">
                {formatIsoDate(entry.createdAt, dateFormat)}
              </span>
              <span aria-hidden className="mx-1.5 shrink-0">
                ·
              </span>
              <span className="shrink-0 whitespace-nowrap font-mono">
                {formatBytes(entry.sizeBytes)}
              </span>
              {entry.vaultId ? (
                <>
                  <span aria-hidden className="mx-1.5 shrink-0">
                    ·
                  </span>
                  <span title={entry.vaultId} className="min-w-0 truncate font-mono">
                    {entry.vaultId}
                  </span>
                </>
              ) : null}
            </p>
            {entry.weakerUnlock ? (
              <p className="mt-0.5 text-xs text-vault-recovery">
                {t("modal.backup.weaker_unlock")}
              </p>
            ) : entry.strongerUnlock ? (
              <p className="mt-0.5 text-xs text-on-surface-variant">
                {t("modal.backup.stronger_unlock")}
              </p>
            ) : null}
            {entry.differentPassword ? (
              <p className="mt-0.5 text-xs text-on-surface-variant">
                {t("modal.backup.different_password")}
              </p>
            ) : null}
            {entry.onRecord ? null : (
              <p className="mt-0.5 text-xs text-on-surface-variant">
                {t("modal.backup.not_on_record")}
              </p>
            )}
            {queued ? (
              <p className="mt-0.5 text-xs text-on-surface-variant">
                {t(DELETING_STATE_I18N[queued])}
              </p>
            ) : null}
          </label>
        </div>
        <div className="flex shrink-0 items-center justify-end gap-1">
          <DropdownMenu
            label={title}
            aboveModal
            trigger={
              <IconButton
                data-row-menu-trigger
                label={t("action.row_options", { name: title })}
                size="row"
                variant="row-action"
                className="text-on-surface-variant"
              >
                <Icon name="more-horizontal" size={18} />
              </IconButton>
            }
            items={items}
          />
          {onSave ? (
            <Button
              variant="secondary"
              size="sm"
              disabled={held}
              className="h-8 shrink-0 px-2 text-xs sm:px-2.5"
              onClick={onSave}
            >
              {t("modal.backup.save")}
            </Button>
          ) : null}
        </div>
      </div>
      {reveal.toast}
      {renameOpen ? (
        <div className="border-t border-outline-variant/20 px-4 py-3">
          <BackupRenameEditor
            initial={entry.name}
            room={entry.nameRoom}
            busy={busy}
            onSave={onRename}
            onCancel={onRenameCancel}
          />
        </div>
      ) : null}
      {panel ? (
        <div ref={panelRef} className="border-t border-outline-variant/20 px-4 py-3">
          {panel}
        </div>
      ) : null}
    </li>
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
  const inputId = useId();
  const [name, setName] = useState(initial);
  const unchanged = name.trim() === initial;
  const max = backupNameMaxChars(room);
  return (
    <form
      className="space-y-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (!unchanged && !busy) onSave(name);
      }}
    >
      <label htmlFor={inputId} className="block text-xs font-medium text-on-surface">
        {t("modal.backup.rename_label")}
      </label>
      <input
        id={inputId}
        type="text"
        value={name}
        autoFocus
        onChange={(event) => setName(fitBackupName(name, event.target.value, room))}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.stopPropagation();
            onCancel();
          }
        }}
        className={settingsControlClass}
      />
      <p className="text-xs text-on-surface-variant">
        {max > 0
          ? t("modal.backup.rename_hint", { max: String(max) })
          : t("modal.backup.rename_no_room")}
      </p>
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
          {t("action.cancel")}
        </Button>
        <Button type="submit" variant="secondary" size="sm" disabled={unchanged || busy}>
          {t("modal.backup.rename_save")}
        </Button>
      </div>
    </form>
  );
}
