import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, StyleSheet, Text, View } from "react-native";
import {
  JOB_ERROR_CODES,
  choiceLabel,
  choiceNameLabel,
  isRpcError,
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
import { useTranslation } from "@/i18n";
import { mobileErrorI18nKey } from "@/lib/errorMessages";
import { Button, Modal } from "@/components/ui";
import { ModalFooterActions } from "@/components/ui/ModalFooterActions";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";
import { DataFolderListSection } from "./DataFolderListSection";
import { DataFolderConfirmFooter } from "./DataFolderConfirmFooter";
import { useDataFolderCopy } from "./useDataFolderCopy";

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
  /** False while vault/row/export/queue work blocks deleting a data folder. */
  canDeleteDataFolder?: boolean;
  /** Export data folder. Absent when this build has no data folder service. */
  exportControls?: DataFolderExportControls;
  /** List toast. An Apply keeps running after the window closes and reports here. */
  onNotice?: (message: string) => void;
}

/**
 * The data folder list on a phone (⋯ menu → Data folder): this device's
 * picked folders and Default (Documents/Upriv) in their order, with the one
 * in use. Apply saves the list and, when the first place changed, opens the
 * first one, in one apply. The ⋯ menu of each choice that holds a data
 * folder opens it until Upriv closes (Open this time) and exports it in a
 * panel in that choice's card; the footer holds Apply alone. The export's
 * folder and its grant stay while the vault list is up.
 *
 * Apply closes the window, and only then loads the new data folder's settings,
 * so its theme and language never flash in it.
 */
export function DataFolderModal({
  open,
  onClose,
  onDirtyChange,
  vaultActivityBlocksChange = false,
  exportControls,
  canDeleteDataFolder = !vaultActivityBlocksChange,
  onNotice,
}: DataFolderModalProps) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  const dataFolder = useDataFolderService();
  const here = hereDevice(useDeviceInfo(useDeviceService()));
  const { settings, adoptDataFolder } = useAppSettingsContext();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [discardConfirmOpen, setDiscardConfirmOpen] = useState(false);
  const {
    busy: dataFolderDeleting,
    enqueue: enqueueDataFolderDelete,
    subscribeFinished,
  } = useDataFolderDelete();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stagedDeletes, setStagedDeletes] =
    useState<readonly StagedDataFolderDelete[]>(EMPTY_STAGED);
  const dataFolderCopy = useDataFolderCopy((stopError) =>
    setError(t(mobileErrorI18nKey(stopError, "error.job_not_stoppable"))),
  );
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
    return subscribeFinished((event) => {
      if (event.target.inUse) return;
      if (event.kind === "done") syncAfterRowDeleted(event.target.row);
      if (event.kind === "failed") retryStatuses();
    });
  }, [open, subscribeFinished, syncAfterRowDeleted, retryStatuses]);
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

  // Vault work started: the list goes back to how it is saved, and Android drops staged deletes.
  useEffect(() => {
    if (exporting) return;
    if (!vaultActivityBlocksChange && canDeleteDataFolder) return;
    setConfirmOpen(false);
    setDiscardConfirmOpen(false);
    if (vaultActivityBlocksChange) resetList();
    setStagedDeletes(EMPTY_STAGED);
    setError(null);
  }, [canDeleteDataFolder, exporting, resetList, vaultActivityBlocksChange]);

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
    hasStagedDeletes &&
    (!canDeleteDataFolder || (stagedInUseDelete && hasListChanges && list.switching));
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

  /** One apply: what it did goes to `done`, and a failure stays in the window. */
  const apply = (
    request: Pick<DataFolderApplyRequest, "changes" | "open">,
    done: (applied: DataFolderApplied) => void,
  ) => {
    const gen = ++busyGen.current;
    submitLock.current = true;
    setError(null);
    setBusy(true);
    const job = dataFolderCopy.begin();
    void (async () => {
      const applied = await dataFolder.apply({
        ...request,
        bootstrap: { locale: settings.ui.locale },
        job,
      });
      if (gen !== busyGen.current) return;
      if (applied.privateRoot === "left_behind") {
        Alert.alert(
          t("modal.data_folder_setup.title"),
          t("modal.data_folder_setup.private_root_left_behind"),
        );
      }
      done(applied);
    })()
      .catch((caught: unknown) => {
        if (gen !== busyGen.current) return;
        // The folder may have changed since its check: check again.
        list.retryStatuses();
        if (openRef.current) setConfirmOpen(false);
        // Documents was not confirmed, or the copy was stopped: nothing changed.
        if (isRpcError(caught) && caught.code === JOB_ERROR_CODES.STOPPED) return;
        const message = t(mobileErrorI18nKey(caught, "modal.data_folder_setup.error_init"));
        if (openRef.current) setError(message);
        else onNotice?.(message);
      })
      .finally(() => {
        dataFolderCopy.end();
        if (gen !== busyGen.current) return;
        submitLock.current = false;
        setBusy(false);
      });
  };

  /** Open this time: that data folder until Upriv closes, with the list as it is. */
  const openNow = (choice: Choice<DataFolderChoice>) => {
    if (submitLock.current || busy) return;
    const folder = choiceLabel(choice, here ? list.saved[here.id] : undefined, t);
    apply({ changes: { groups: {} }, open: choice }, () => {
      if (openRef.current) onClose();
      onNotice?.(t("folder_list.switch.data_folder_opened", { folder }));
      void adoptDataFolder();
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

    apply({ changes: list.changes }, ({ switched, firstAway }) => {
      const notice = firstAway
        ? t("modal.data_folder.first_away", {
            first: choiceNameLabel(firstAway.choice, t),
            reason: t(`folder_list.status.${firstAway.reason}`),
          })
        : t("toast.data_folder_applied");
      if (toDelete.length > 0) {
        if (switched) void adoptDataFolder();
        setConfirmOpen(false);
        setStagedDeletes(EMPTY_STAGED);
        list.reload();
        const started = enqueueDataFolderDelete(toDelete);
        const takesOver = started && toDelete.some((item) => item.target.inUse);
        if (takesOver) onClose();
        if (firstAway || (!takesOver && !openRef.current)) onNotice?.(notice);
        return;
      }
      if (openRef.current) onClose();
      onNotice?.(notice);
      if (switched) void adoptDataFolder();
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
    <View style={styles.footerCol}>
      <Text style={typography.bodyMuted}>{t("modal.settings.discard_confirm")}</Text>
      <ModalFooterActions layout="confirm">
        <Button
          variant="danger"
          label={t("modal.settings.discard_confirm_action")}
          onPress={handleDiscardAndClose}
        />
        <Button
          variant="ghost"
          label={t("modal.settings.discard_keep_editing")}
          onPress={dismissFooterConfirm}
        />
      </ModalFooterActions>
    </View>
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
      copy={dataFolderCopy.copy}
      onStopCopy={dataFolderCopy.stop}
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
      <View style={styles.body}>
        <Text style={typography.bodyMuted}>{t("modal.data_folder.body")}</Text>
        {dataFolderDeleting ? (
          <Text style={typography.bodyMuted}>{t("modal.data_folder.waits_delete")}</Text>
        ) : showActivityNotice ? (
          <Text
            style={[typography.body, { color: colors.onErrorContainer }]}
            accessibilityRole="text"
          >
            {t("modal.data_folder.blocked_vault_activity")}
          </Text>
        ) : null}
        <DataFolderListSection
          list={list}
          here={here}
          showInUse
          disabled={listLocked}
          applyBusy={busy}
          primaryAction="apply"
          canDelete={canDeleteDataFolder}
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
          <Text
            style={[typography.body, { color: colors.onErrorContainer }]}
            accessibilityRole="alert"
          >
            {error}
          </Text>
        ) : null}
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  body: { gap: spacing.md },
  footerCol: { gap: spacing.md },
});
