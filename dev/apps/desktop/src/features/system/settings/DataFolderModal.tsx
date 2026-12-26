import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Modal } from "@/components/ui";
import { useTranslation } from "@/i18n";
import {
  choiceLabel,
  choiceNameLabel,
  type Choice,
  type DataFolderApplied,
  type DataFolderApplyRequest,
  type DataFolderChoice,
} from "@upriv/shared";
import {
  hereDevice,
  opensStagedDelete,
  useDataFolderDelete,
  useDataFolderList,
  useDeviceInfo,
  type StagedDataFolderDelete,
} from "@upriv/shared/react";
import { useDeviceService, useDataFolderService } from "@/platform/services";
import {
  useDataFolderExportDestination,
  type DataFolderExportControls,
} from "@/features/system/data-folder-export";
import { useAppSettingsContext } from "./AppSettingsContext";
import { DataFolderListSection } from "./DataFolderListSection";
import { DataFolderConfirmFooter } from "./DataFolderConfirmFooter";
import { desktopErrorI18nKey } from "@/lib/errorMessages";

const EMPTY_STAGED: readonly StagedDataFolderDelete[] = [];

interface DataFolderModalProps {
  open: boolean;
  onClose: () => void;
  /** Report unsaved draft so the list shell can refuse opening System Settings. */
  onDirtyChange?: (dirty: boolean) => void;
  /**
   * True while any list vault is open / opening / closing / creating.
   * Modal stays openable; the list and Apply stay locked (closed + recovery OK).
   */
  vaultActivityBlocksChange?: boolean;
  /** False while vault/row/export/queue work blocks deleting the active data folder. */
  canDeleteInUse?: boolean;
  /** Export data folder. Absent when this build has no data folder service. */
  exportControls?: DataFolderExportControls;
  /** List toast. An Apply keeps running after the window closes and reports here. */
  onNotice?: (message: string) => void;
}

/**
 * The data folder list (⋯ menu → Data folder): this device's folders in
 * their order, with the one in use. Apply saves the list and, when the first
 * place changed, opens the first one, in one `data_folder_apply`. Not part
 * of System settings Save. The ⋯ menu of each choice that holds a data
 * folder, Default included, opens it until Upriv closes (Open this time) and
 * exports it in a panel in that choice's card; the footer holds Apply alone.
 * The export's folder stays while the vault list is up.
 */
export function DataFolderModal({
  open,
  onClose,
  onDirtyChange,
  vaultActivityBlocksChange = false,
  canDeleteInUse = !vaultActivityBlocksChange,
  exportControls,
  onNotice,
}: DataFolderModalProps) {
  const { t } = useTranslation();
  const dataFolder = useDataFolderService();
  const here = hereDevice(useDeviceInfo(useDeviceService()));
  const { settings, adoptDataFolder } = useAppSettingsContext();
  const {
    busy: dataFolderDeleting,
    enqueue: enqueueDataFolderDelete,
    subscribeFinished: subscribeDeleteFinished,
  } = useDataFolderDelete();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [discardConfirmOpen, setDiscardConfirmOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stagedDeletes, setStagedDeletes] =
    useState<readonly StagedDataFolderDelete[]>(EMPTY_STAGED);
  const exportDestination = useDataFolderExportDestination();
  const { resetZipName: resetExportZipName, setIncludeLogs: setExportIncludeLogs } =
    exportDestination;
  const { cancelPick: cancelExportPick } = exportDestination.folder;
  const exportFailed = exportControls?.failure != null;
  const clearExportFailure = exportControls?.clearFailure;
  const list = useDataFolderList({
    service: dataFolder,
    here,
    active: open,
    opening: false,
    primaryAction: "apply",
  });
  const { reset: resetList, syncAfterRowDeleted, retryStatuses } = list;

  useEffect(() => {
    if (!open) return;
    return subscribeDeleteFinished((event) => {
      if (event.target.inUse) return;
      if (event.kind === "done") {
        syncAfterRowDeleted(event.target.row);
      } else if (event.kind === "failed") {
        retryStatuses();
      }
    });
  }, [open, retryStatuses, subscribeDeleteFinished, syncAfterRowDeleted]);
  const submitLock = useRef(false);
  /** Bumped only when Apply runs past `OPERATION_LIMIT_MS`; closing never drops a result. */
  const busyGen = useRef(0);
  const openRef = useRef(open);
  openRef.current = open;
  // Export holds Apply, but owns no part of the list draft.
  const [exportOpen, setExportOpen] = useState(false);
  const exporting = exportControls?.job != null;
  const hasListChanges = (!vaultActivityBlocksChange || exporting) && list.dirty;
  const hasStagedDeletes = stagedDeletes.length > 0;
  const stagedInUseDelete = stagedDeletes.some((item) => item.target.inUse);
  const draftDirty = hasListChanges || hasStagedDeletes;

  useEffect(() => {
    onDirtyChange?.(open && draftDirty);
    return () => onDirtyChange?.(false);
  }, [draftDirty, onDirtyChange, open]);

  useEffect(() => {
    setConfirmOpen(false);
    setDiscardConfirmOpen(false);
    setError(null);
    setStagedDeletes(EMPTY_STAGED);
    if (open) {
      clearExportFailure?.();
      resetExportZipName();
      // Include logs starts off at each opening; Include backups keeps its choice.
      setExportIncludeLogs(false);
      return;
    }
    // An Apply in flight keeps running; its outcome comes back as a list toast.
    cancelExportPick();
  }, [cancelExportPick, clearExportFailure, open, resetExportZipName, setExportIncludeLogs]);

  // A fresh name after each export. A failed one keeps what was typed.
  const wasExporting = useRef(exporting);
  useEffect(() => {
    if (wasExporting.current && !exporting && !exportFailed) resetExportZipName();
    wasExporting.current = exporting;
  }, [exportFailed, exporting, resetExportZipName]);

  // Vault work started: the list goes back to how it is saved, and any staged in-use delete drops.
  useEffect(() => {
    if (exporting) return;
    if (!vaultActivityBlocksChange) return;
    setConfirmOpen(false);
    setDiscardConfirmOpen(false);
    resetList();
    setStagedDeletes((current) => {
      const kept = current.filter((item) => !item.target.inUse);
      return kept.length === current.length ? current : kept;
    });
    setError(null);
  }, [exporting, resetList, vaultActivityBlocksChange]);

  const dismissFooterConfirm = useCallback(() => {
    setConfirmOpen(false);
    setDiscardConfirmOpen(false);
  }, []);

  const onListEdit = useCallback(() => {
    dismissFooterConfirm();
    setError(null);
  }, [dismissFooterConfirm]);

  const stageDelete = useCallback(
    (staged: StagedDataFolderDelete) => {
      dismissFooterConfirm();
      setError(null);
      setStagedDeletes((current) => [
        ...current.filter((item) => item.target.row !== staged.target.row),
        staged,
      ]);
    },
    [dismissFooterConfirm],
  );

  const unstageDelete = useCallback(
    (row: number | null) => {
      dismissFooterConfirm();
      setError(null);
      setStagedDeletes((current) => current.filter((item) => item.target.row !== row));
    },
    [dismissFooterConfirm],
  );

  const requestClose = useCallback(() => {
    // A folder being applied is not a draft: Apply keeps running and reports with a toast.
    if (busy) {
      onClose();
      return;
    }
    if (confirmOpen || discardConfirmOpen) {
      dismissFooterConfirm();
      return;
    }
    if (draftDirty) {
      setDiscardConfirmOpen(true);
      return;
    }
    onClose();
  }, [busy, confirmOpen, discardConfirmOpen, dismissFooterConfirm, draftDirty, onClose]);

  const handleDiscardAndClose = useCallback(() => {
    resetList();
    setStagedDeletes(EMPTY_STAGED);
    dismissFooterConfirm();
    onClose();
  }, [dismissFooterConfirm, onClose, resetList]);

  const stagedDeleteBlocked =
    stagedInUseDelete && (!canDeleteInUse || (hasListChanges && list.switching));
  const applyBlocked =
    exporting ||
    dataFolderDeleting ||
    (!hasListChanges && !hasStagedDeletes) ||
    (hasListChanges && list.blocksPrimary) ||
    opensStagedDelete(list, stagedDeletes) ||
    stagedDeleteBlocked;

  const requestApply = () => {
    if (busy || applyBlocked || confirmOpen) return;
    setDiscardConfirmOpen(false);
    setConfirmOpen(true);
  };

  /** One `data_folder_apply`: what it did goes to `done`, and a failure stays in the window. */
  const apply = (
    request: Omit<DataFolderApplyRequest, "bootstrap">,
    done: (applied: DataFolderApplied) => Promise<void>,
  ) => {
    const gen = ++busyGen.current;
    submitLock.current = true;
    setError(null);
    setBusy(true);
    void (async () => {
      const applied = await dataFolder.apply({
        ...request,
        bootstrap: { locale: settings.ui.locale },
      });
      if (gen === busyGen.current) await done(applied);
    })()
      .catch((caught: unknown) => {
        if (gen !== busyGen.current) return;
        // The folder may have changed since its check: check again.
        list.retryStatuses();
        const message = t(desktopErrorI18nKey(caught, "modal.data_folder_setup.error_init"));
        if (openRef.current) {
          setConfirmOpen(false);
          setError(message);
        } else {
          onNotice?.(message);
        }
      })
      .finally(() => {
        if (gen !== busyGen.current) return;
        submitLock.current = false;
        setBusy(false);
      });
  };

  /** Open this time: that data folder until Upriv closes, with the list as it is. */
  const openNow = (choice: Choice<DataFolderChoice>) => {
    if (submitLock.current || busy) return;
    const folder = choiceLabel(choice, here ? list.saved[here.id] : undefined, t);
    apply({ changes: { groups: {} }, open: choice }, async () => {
      if (openRef.current) onClose();
      onNotice?.(t("folder_list.switch.data_folder_opened", { folder }));
      await adoptDataFolder();
    });
  };

  const commitApply = () => {
    if (submitLock.current || busy || applyBlocked) return;
    const toDelete = [...stagedDeletes];
    setError(null);

    if (!hasListChanges) {
      setConfirmOpen(false);
      setStagedDeletes(EMPTY_STAGED);
      if (enqueueDataFolderDelete(toDelete) && toDelete.some((item) => item.target.inUse)) {
        onClose();
      }
      return;
    }

    apply({ changes: list.changes }, async ({ switched, firstAway }) => {
      const notice = firstAway
        ? t("modal.data_folder.first_away", {
            first: choiceNameLabel(firstAway.choice, t),
            reason: t(`folder_list.status.${firstAway.reason}`),
          })
        : t("toast.data_folder_applied");
      if (toDelete.length > 0) {
        if (switched) await adoptDataFolder();
        setConfirmOpen(false);
        setStagedDeletes(EMPTY_STAGED);
        list.reload();
        const started = enqueueDataFolderDelete(toDelete);
        const takesOver = started && toDelete.some((item) => item.target.inUse);
        if (takesOver) onClose();
        if (firstAway || (!takesOver && !openRef.current)) onNotice?.(notice);
        return;
      }
      // Close before the new data folder's settings load, so its theme and
      // language never flash in this window.
      if (openRef.current) onClose();
      onNotice?.(notice);
      if (switched) await adoptDataFolder();
    });
  };

  // A running export explains its own hold, so the activity notice waits until it ends.
  const showActivityNotice =
    !dataFolderDeleting &&
    exportControls?.job == null &&
    (vaultActivityBlocksChange || exportControls?.canStart === false);
  const listLocked = vaultActivityBlocksChange || busy || exporting;

  const deleteConfirmNotes = hasStagedDeletes
    ? [
        stagedDeletes.length === 1
          ? t("modal.data_folder.apply_confirm_delete_one")
          : t("modal.data_folder.apply_confirm_delete", { count: stagedDeletes.length }),
      ]
    : [];

  const footer = discardConfirmOpen ? (
    <div className="flex flex-col gap-3">
      <div className="text-sm" aria-live="polite">
        <p className="text-on-surface-variant">{t("modal.settings.discard_confirm")}</p>
      </div>
      <div className="flex flex-col gap-2 sm:flex-row-reverse sm:flex-wrap sm:justify-start [&_button]:w-full sm:[&_button]:w-auto">
        <Button variant="danger" size="md" onClick={handleDiscardAndClose}>
          {t("modal.settings.discard_confirm_action")}
        </Button>
        <Button variant="ghost" size="md" onClick={dismissFooterConfirm}>
          {t("modal.settings.discard_keep_editing")}
        </Button>
      </div>
    </div>
  ) : exporting || (exportOpen && !draftDirty) ? null : (
    <DataFolderConfirmFooter
      busy={busy}
      blocked={applyBlocked}
      confirmOpen={confirmOpen}
      primaryAction="apply"
      notes={hasListChanges ? list.gate.confirmNotes : []}
      extraNotes={deleteConfirmNotes}
      onRequestPrimary={requestApply}
      onConfirmPrimary={commitApply}
      onCancelConfirm={() => setConfirmOpen(false)}
      onBusyTimeout={() => {
        busyGen.current += 1;
        submitLock.current = false;
        setBusy(false);
        setConfirmOpen(false);
        setError(t("loading.timed_out"));
      }}
    />
  );

  return (
    <Modal
      open={open}
      title={t("modal.data_folder.title")}
      titleIcon="folder"
      onClose={requestClose}
      panelClassName="max-w-2xl"
      footer={footer}
    >
      <div
        className="space-y-3"
        onPointerDown={() => {
          if (confirmOpen || discardConfirmOpen) dismissFooterConfirm();
        }}
      >
        <p className="text-sm leading-relaxed text-on-surface-variant">
          {t("modal.data_folder.body")}
        </p>
        {dataFolderDeleting ? (
          <p
            className="rounded-md bg-surface-container px-3 py-2 text-sm text-on-surface-variant"
            role="status"
          >
            {t("modal.data_folder.waits_delete")}
          </p>
        ) : showActivityNotice ? (
          <p
            className="rounded-md bg-error-container/10 px-3 py-2 text-sm text-on-error-container"
            role="status"
          >
            {t("modal.data_folder.blocked_vault_activity")}
          </p>
        ) : null}
        <DataFolderListSection
          list={list}
          here={here}
          showInUse
          disabled={listLocked}
          applyBusy={busy}
          primaryAction="apply"
          canDeleteInUse={canDeleteInUse}
          onExportPanelChange={setExportOpen}
          exportControls={exportControls}
          exportDestination={exportDestination}
          onOpenNow={openNow}
          stagedDeletes={stagedDeletes}
          onStageDelete={stageDelete}
          onUnstageDelete={unstageDelete}
          tooNewLine={t("modal.data_folder.list_too_new")}
          onEdit={onListEdit}
        />
        {error ? (
          <p
            className="rounded-md bg-error-container/10 px-3 py-2 text-sm text-on-error-container"
            role="alert"
          >
            {error}
          </p>
        ) : null}
      </div>
    </Modal>
  );
}
