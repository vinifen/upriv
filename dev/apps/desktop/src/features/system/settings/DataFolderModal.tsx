import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Button, Modal } from "@/components/ui";
import { PolicyRadioOption } from "@/components/settings";
import { useTranslation } from "@/i18n";
import {
  DATA_FOLDER_LIST,
  dataFolderExportPending,
  selectHere,
  selectionHere,
} from "@upriv/shared";
import {
  hereDevice,
  useDataFolderDelete,
  useDataFolderList,
  useDeviceInfo,
  type StagedDataFolderDelete,
} from "@upriv/shared/react";
import { useDeviceService, useDataFolderService } from "@/platform/services";
import {
  DataFolderExportFooter,
  DataFolderExportPanel,
  useDataFolderExportDestination,
  type DataFolderExportControls,
} from "@/features/system/data-folder-export";
import { useAppSettingsContext } from "./AppSettingsContext";
import { DataFolderListSection } from "./DataFolderListSection";
import { DataFolderConfirmFooter } from "./DataFolderConfirmFooter";
import { desktopErrorI18nKey } from "@/lib/errorMessages";

const APPLIED_INDICATOR_MS = 900;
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
 * The data folder list (⋯ menu → Data folder): this device's folders with
 * the one in use, Apply opening the folder it selects in one
 * `data_folder_apply`. Not part of System settings Save.
 * Export a copy is a further option below the list, and the one footer
 * button follows the choice (Apply / Export / Stop export). Choosing it drops
 * the list's draft, so the copy is always of the folder in use; choosing a
 * folder again goes back.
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
  const exportGroup = useId();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [discardConfirmOpen, setDiscardConfirmOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [appliedVisible, setAppliedVisible] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stagedDeletes, setStagedDeletes] =
    useState<readonly StagedDataFolderDelete[]>(EMPTY_STAGED);
  /** Export a copy is the chosen option. A running export keeps it chosen. */
  const [exportChosen, setExportChosen] = useState(false);
  const exportDestination = useDataFolderExportDestination();
  const { resetZipName: resetExportZipName } = exportDestination;
  const { cancelPick: cancelExportPick } = exportDestination.folder;
  const exportSelected = exportControls != null && (exportChosen || exportControls.job != null);
  const exportWritten = exportControls?.written ?? null;
  const clearExportWritten = exportControls?.clearWritten;
  // Chosen and still missing its folder or a usable name: the step left before Export.
  const exportNeedsStep =
    exportSelected &&
    exportControls?.job == null &&
    dataFolderExportPending(exportDestination.folder.path, exportDestination.zipName) !== null;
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
  const appliedHideRef = useRef<ReturnType<typeof setTimeout>>();
  const hasListChanges = !vaultActivityBlocksChange && list.dirty;
  const hasStagedDeletes = stagedDeletes.length > 0;
  const stagedInUseDelete = stagedDeletes.some((item) => item.target.inUse);
  const draftDirty = hasListChanges || hasStagedDeletes;

  useEffect(() => {
    onDirtyChange?.(open && draftDirty);
    return () => onDirtyChange?.(false);
  }, [draftDirty, onDirtyChange, open]);

  useEffect(() => {
    return () => clearTimeout(appliedHideRef.current);
  }, []);

  useEffect(() => {
    setConfirmOpen(false);
    setDiscardConfirmOpen(false);
    setAppliedVisible(false);
    setError(null);
    setExportChosen(false);
    setStagedDeletes(EMPTY_STAGED);
    clearTimeout(appliedHideRef.current);
    // The saved line belongs to one opening of the window; the folder stays.
    clearExportWritten?.();
    if (open) {
      resetExportZipName();
      return;
    }
    // An Apply in flight keeps running; its outcome comes back as a list toast.
    cancelExportPick();
  }, [cancelExportPick, clearExportWritten, open, resetExportZipName]);

  // A fresh name after each export. A failed one keeps what was typed.
  useEffect(() => {
    if (exportWritten) resetExportZipName();
  }, [exportWritten, resetExportZipName]);

  // Vault work started: the list goes back to how it is saved, and any staged in-use delete drops.
  useEffect(() => {
    if (!vaultActivityBlocksChange) return;
    setConfirmOpen(false);
    setDiscardConfirmOpen(false);
    resetList();
    setStagedDeletes((current) => {
      const kept = current.filter((item) => !item.target.inUse);
      return kept.length === current.length ? current : kept;
    });
    setError(null);
  }, [resetList, vaultActivityBlocksChange]);

  const dismissFooterConfirm = useCallback(() => {
    setConfirmOpen(false);
    setDiscardConfirmOpen(false);
  }, []);

  const onListEdit = useCallback(() => {
    setExportChosen(false);
    dismissFooterConfirm();
    setError(null);
  }, [dismissFooterConfirm]);

  const stageDelete = useCallback(
    (staged: StagedDataFolderDelete) => {
      setExportChosen(false);
      dismissFooterConfirm();
      setError(null);
      const next = [
        ...stagedDeletes.filter((item) => item.target.row !== staged.target.row),
        staged,
      ];
      setStagedDeletes(next);
      // A non-in-use choice marked for deletion cannot stay selected in the list draft.
      if (here && !vaultActivityBlocksChange && !staged.target.inUse) {
        const stagedChoice = staged.target.row ?? "default";
        if (list.selection === stagedChoice) {
          const stagedRows = new Set(next.map((item) => item.target.row));
          const savedSel = selectionHere(list.saved, here.id, DATA_FOLDER_LIST);
          const fallback = !stagedRows.has(typeof savedSel === "number" ? savedSel : null)
            ? savedSel
            : ((list.draft[here.id]?.rows.find((r) => !stagedRows.has(r.number))?.number ??
                "default") as typeof savedSel);
          if (fallback !== stagedChoice) {
            list.setDraft(selectHere(list.draft, here, DATA_FOLDER_LIST, fallback));
          }
        }
      }
    },
    [dismissFooterConfirm, here, list, stagedDeletes, vaultActivityBlocksChange],
  );

  const unstageDelete = useCallback(
    (row: number | null) => {
      dismissFooterConfirm();
      setError(null);
      setStagedDeletes((current) => current.filter((item) => item.target.row !== row));
    },
    [dismissFooterConfirm],
  );

  // The copy is of the folder in use, so the list's draft and staged deletes are dropped.
  // Choosing the option opens nothing; its folder field and Choose folder do.
  const selectExport = useCallback(() => {
    setExportChosen(true);
    resetList();
    setStagedDeletes(EMPTY_STAGED);
    dismissFooterConfirm();
    setError(null);
  }, [dismissFooterConfirm, resetList]);

  const requestClose = useCallback(() => {
    // The Applied line closes the window itself a moment later.
    if (appliedVisible) return;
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
  }, [
    appliedVisible,
    busy,
    confirmOpen,
    discardConfirmOpen,
    dismissFooterConfirm,
    draftDirty,
    onClose,
  ]);

  const handleDiscardAndClose = useCallback(() => {
    resetList();
    setStagedDeletes(EMPTY_STAGED);
    dismissFooterConfirm();
    onClose();
  }, [dismissFooterConfirm, onClose, resetList]);

  const stagedDeleteBlocked =
    stagedInUseDelete && (!canDeleteInUse || (hasListChanges && list.switching));
  const applyBlocked =
    dataFolderDeleting ||
    (!hasListChanges && !hasStagedDeletes) ||
    (hasListChanges && list.blocksPrimary) ||
    stagedDeletes.some(
      ({ target }) => !target.inUse && (target.row ?? "default") === list.selection,
    ) ||
    stagedDeleteBlocked;
  const effectiveExportControls = exportControls
    ? { ...exportControls, canStart: exportControls.canStart && !dataFolderDeleting }
    : undefined;

  const requestApply = () => {
    if (busy || appliedVisible || applyBlocked || confirmOpen) return;
    setDiscardConfirmOpen(false);
    setConfirmOpen(true);
  };

  const commitApply = () => {
    if (submitLock.current || busy || appliedVisible || applyBlocked) return;
    const toDelete = [...stagedDeletes];
    const applyList = hasListChanges;
    setError(null);

    if (!applyList) {
      setConfirmOpen(false);
      setStagedDeletes(EMPTY_STAGED);
      if (enqueueDataFolderDelete(toDelete) && toDelete.some((item) => item.target.inUse)) {
        onClose();
      }
      return;
    }

    const gen = ++busyGen.current;
    submitLock.current = true;
    setBusy(true);
    void (async () => {
      const applied = await dataFolder.apply({
        changes: list.changes,
        bootstrap: { locale: settings.ui.locale },
      });
      if (gen !== busyGen.current) return;
      if (applied.switched) await adoptDataFolder();
      if (toDelete.length > 0) {
        setConfirmOpen(false);
        setStagedDeletes(EMPTY_STAGED);
        list.reload();
        const started = enqueueDataFolderDelete(toDelete);
        if (started && toDelete.some((item) => item.target.inUse)) {
          onClose();
        } else if (!openRef.current) {
          onNotice?.(t("modal.data_folder.applied"));
        }
        return;
      }
      if (!openRef.current) {
        onNotice?.(t("modal.data_folder.applied"));
        return;
      }
      setConfirmOpen(false);
      setAppliedVisible(true);
      clearTimeout(appliedHideRef.current);
      appliedHideRef.current = setTimeout(() => {
        if (gen !== busyGen.current) return;
        setAppliedVisible(false);
        onClose();
      }, APPLIED_INDICATOR_MS);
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

  // A running export explains its own hold, so the activity notice waits until it ends.
  const showActivityNotice =
    !dataFolderDeleting &&
    exportControls?.job == null &&
    (vaultActivityBlocksChange || exportControls?.canStart === false);
  const listLocked =
    vaultActivityBlocksChange || busy || appliedVisible || exportControls?.job != null;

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
  ) : effectiveExportControls && exportSelected ? (
    <DataFolderExportFooter controls={effectiveExportControls} destination={exportDestination} />
  ) : (
    <DataFolderConfirmFooter
      busy={busy || appliedVisible}
      blocked={applyBlocked}
      confirmOpen={confirmOpen}
      primaryAction="apply"
      noteKeys={hasListChanges ? list.gate.confirmNotes : []}
      extraNotes={deleteConfirmNotes}
      successKey={appliedVisible ? "modal.data_folder.applied" : undefined}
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
      panelClassName="max-w-lg"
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
          applyBusy={busy || appliedVisible}
          primaryAction="apply"
          canDeleteInUse={canDeleteInUse}
          dataFolderExporting={exportControls?.job != null}
          selectionSwitching={hasListChanges && list.switching}
          stagedDeletes={stagedDeletes}
          onStageDelete={stageDelete}
          onUnstageDelete={unstageDelete}
          noneChecked={exportSelected}
          tooNewLine={t("modal.data_folder.list_too_new")}
          onEdit={onListEdit}
        />
        {effectiveExportControls ? (
          <div className="space-y-2 pt-2">
            <div className="space-y-1.5">
              <h3 className="text-sm font-medium text-on-surface">
                {t("modal.data_folder.copy_heading")}
              </h3>
              <p className="text-xs leading-relaxed text-on-surface-variant">
                {t("modal.data_folder.copy_hint")}
              </p>
            </div>
            <PolicyRadioOption
              groupName={exportGroup}
              value="export"
              checked={exportSelected}
              attention={exportNeedsStep}
              title={t("modal.data_folder_export.title")}
              description={t("modal.data_folder_export.body")}
              disabled={
                busy ||
                appliedVisible ||
                (effectiveExportControls.job == null && !effectiveExportControls.canStart)
              }
              onSelect={selectExport}
              // Shown always, and inactive until the option is chosen.
              footer={
                <DataFolderExportPanel
                  controls={effectiveExportControls}
                  destination={exportDestination}
                />
              }
            />
          </div>
        ) : null}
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
