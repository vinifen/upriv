import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, StyleSheet, Text, View } from "react-native";
import {
  DATA_FOLDER_LIST,
  JOB_ERROR_CODES,
  isRpcError,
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
  /** False while vault/row/export/queue work blocks deleting a data folder. */
  canDeleteDataFolder?: boolean;
  /** Export data folder. Absent when this build has no data folder service. */
  exportControls?: DataFolderExportControls;
  /** List toast. An Apply keeps running after the window closes and reports here. */
  onNotice?: (message: string) => void;
}

/**
 * The data folder list on a phone (⋯ menu → Data folder): this device's
 * picked folders with Default (Documents/Upriv), Apply opening the folder it
 * selects in one apply. Export sits in the ⋯ menu of each choice that holds a
 * data folder, Default included, and opens its panel in that choice's card;
 * the footer holds Apply alone. The export's folder and its grant stay while
 * the vault list is up.
 *
 * Apply shows Applied, closes, and only then loads the new data folder's
 * settings, so its theme and language never flash in this window.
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
  const [appliedVisible, setAppliedVisible] = useState(false);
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
  const exportWritten = exportControls?.written ?? null;
  const clearExportWritten = exportControls?.clearWritten;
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
  const appliedHideRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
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
    return () => clearTimeout(appliedHideRef.current);
  }, []);

  useEffect(() => {
    setConfirmOpen(false);
    setDiscardConfirmOpen(false);
    setAppliedVisible(false);
    setError(null);
    setStagedDeletes(EMPTY_STAGED);
    clearTimeout(appliedHideRef.current);
    // The saved line belongs to one opening of the window; the folder stays.
    clearExportWritten?.();
    if (open) {
      resetExportZipName();
      // Include logs starts off at each opening; Include backups keeps its choice.
      setExportIncludeLogs(false);
      return;
    }
    // An Apply in flight keeps running; its outcome comes back as a list toast.
    cancelExportPick();
  }, [cancelExportPick, clearExportWritten, open, resetExportZipName, setExportIncludeLogs]);

  // A fresh name after each export. A failed one keeps what was typed.
  useEffect(() => {
    if (exportWritten) resetExportZipName();
  }, [exportWritten, resetExportZipName]);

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
    hasStagedDeletes &&
    (!canDeleteDataFolder || (stagedInUseDelete && hasListChanges && list.switching));
  const applyBlocked =
    exporting ||
    dataFolderDeleting ||
    (!hasListChanges && !hasStagedDeletes) ||
    (hasListChanges && list.blocksPrimary) ||
    stagedDeletes.some(
      ({ target }) => !target.inUse && (target.row ?? "default") === list.selection,
    ) ||
    stagedDeleteBlocked;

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
    const job = dataFolderCopy.begin();
    void (async () => {
      const applied = await dataFolder.apply({
        changes: list.changes,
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
      const adopt = () => {
        if (applied.switched) void adoptDataFolder();
      };
      if (toDelete.length > 0) {
        adopt();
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
        adopt();
        return;
      }
      // Applied briefly, then close before the new data folder's settings load.
      setConfirmOpen(false);
      setAppliedVisible(true);
      clearTimeout(appliedHideRef.current);
      appliedHideRef.current = setTimeout(() => {
        if (gen !== busyGen.current) return;
        setAppliedVisible(false);
        onClose();
        adopt();
      }, APPLIED_INDICATOR_MS);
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
  ) : exporting || (exportOpen && !draftDirty && !appliedVisible) ? null : (
    <DataFolderConfirmFooter
      busy={busy || appliedVisible}
      blocked={applyBlocked}
      confirmOpen={confirmOpen}
      primaryAction="apply"
      notes={hasListChanges ? list.gate.confirmNotes : []}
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
          applyBusy={busy || appliedVisible}
          primaryAction="apply"
          canDelete={canDeleteDataFolder}
          onExportPanelChange={setExportOpen}
          exportControls={exportControls}
          exportDestination={exportDestination}
          selectionSwitching={hasListChanges && list.switching}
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
