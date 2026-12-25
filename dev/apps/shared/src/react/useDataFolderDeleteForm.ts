import { useCallback, useEffect, useRef, useState } from "react";
import {
  DATA_FOLDER_ERROR_CODES,
  DEFAULT_DELETE_MODE,
  RpcError,
  dataFolderDeleteConfirmPhrase,
  deviceName,
  deviceSystemI18nKey,
  type DataFolderDeleteProbe,
  type DataFolderPlainKeptWarning,
  type DeleteMode,
  type ListTranslate,
} from "../domain";
import type { I18nKey } from "../i18n/catalog";
import type { DataFolderService } from "../services";
import {
  useDataFolderDelete,
  type DataFolderDeleteTarget,
  type StagedDataFolderDelete,
} from "./DataFolderDeleteContext";

export type DataFolderDeleteFormTarget = Omit<DataFolderDeleteTarget, "inUse" | "confirmation">;

interface DeleteFormOptions {
  target: DataFolderDeleteFormTarget;
  /** Existing staged delete for this choice when editing its options before Apply / Continue. */
  initial?: StagedDataFolderDelete | null;
  dataFolder: Pick<DataFolderService, "deleteProbe">;
  t: ListTranslate;
  idle: boolean;
  /** Android grants can alias the active folder, so every target requires idle vaults. */
  requireIdle: boolean;
  dataFolderExporting: boolean;
  /**
   * True when the draft already switches away from the active data folder,
   * which conflicts with marking that active folder for deletion in the same Apply.
   */
  selectionSwitching?: boolean;
  /** Called when the user confirms the form inside the card, staging it for Apply / Continue. */
  onStage: (staged: StagedDataFolderDelete) => void;
  /** How the app names a path core answered: a phone names a folder by where it is. */
  shownPath?: (path: string) => string;
}

const PLAIN_REASON_KEYS: Record<DataFolderPlainKeptWarning["reason"], I18nKey> = {
  elsewhere: "modal.data_folder_delete.plain_reason.elsewhere",
  away: "modal.data_folder_delete.plain_reason.away",
  too_new: "modal.data_folder_delete.plain_reason.too_new",
  unreadable: "modal.data_folder_delete.plain_reason.unreadable",
};

/** Probe a saved choice and stage a fresh delete or recorded Continue for Apply / Continue. */
export function useDataFolderDeleteForm({
  target,
  initial = null,
  dataFolder,
  t,
  idle,
  requireIdle,
  dataFolderExporting,
  selectionSwitching = false,
  onStage,
  shownPath = (path) => path,
}: DeleteFormOptions) {
  const { busy: deleteBusy } = useDataFolderDelete();

  const [probe, setProbe] = useState<DataFolderDeleteProbe | null>(null);
  const [probeError, setProbeError] = useState<unknown>(null);
  const [probeAttempt, setProbeAttempt] = useState(0);
  const [mode, setMode] = useState<DeleteMode>(initial?.mode ?? DEFAULT_DELETE_MODE);
  const [removeOutsideBackups, setRemoveOutsideBackups] = useState(
    initial?.outsideBackups ?? false,
  );
  const [confirm, setConfirm] = useState("");
  const hadInitialRef = useRef(initial !== null);

  const retryProbe = useCallback(() => {
    setProbe(null);
    setProbeError(null);
    setProbeAttempt((n) => n + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    setProbe(null);
    setProbeError(null);
    void dataFolder.deleteProbe(target.row, target.rowPath).then(
      (result) => {
        if (cancelled) return;
        if ((target.rowPath ?? null) !== result.rowPath) {
          setProbeError(
            new RpcError(DATA_FOLDER_ERROR_CODES.DELETE_CHANGED, "Data folder changed"),
          );
          return;
        }
        setProbe(result);
        setConfirm("");
        if (!hadInitialRef.current) setRemoveOutsideBackups(false);
      },
      (error: unknown) => {
        if (cancelled) return;
        setProbeError(error);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [dataFolder, probeAttempt, target.row, target.rowPath]);

  const unfinished = probe !== null && probe.recorded !== null;
  const recordedMode = probe?.recorded ?? DEFAULT_DELETE_MODE;
  const phrase = probe ? dataFolderDeleteConfirmPhrase(probe) : "";
  const holdKey: I18nKey | null =
    deleteBusy || dataFolderExporting
      ? "modal.data_folder_delete.hold_job"
      : !idle && (requireIdle || probe?.inUse)
        ? "modal.data_folder_delete.hold_busy"
        : probe?.inUse && selectionSwitching
          ? "modal.data_folder_delete.hold_switch"
          : null;

  const canSubmit = probe !== null && holdKey === null && (unfinished || confirm.trim() === phrase);

  const submit = () => {
    if (!canSubmit || !probe) return;
    const chosenMode = unfinished ? recordedMode : mode;
    const chosenOutside = unfinished
      ? probe.recordedOutsideBackups
      : probe.hasOutsideBackups && removeOutsideBackups;
    setConfirm("");
    onStage({
      target: {
        row: target.row,
        rowPath: target.rowPath,
        confirmation: probe.confirmation,
        inUse: probe.inUse,
        fromGate: target.fromGate,
      },
      mode: chosenMode,
      outsideBackups: chosenOutside,
      unfinished,
    });
  };

  const formatPlainKept = (item: DataFolderPlainKeptWarning, loaded: DataFolderDeleteProbe) => {
    const reason = t(PLAIN_REASON_KEYS[item.reason]);
    if (item.path) {
      const device = item.system
        ? item.device
          ? deviceName(item.device, item.system, loaded.devices, t)
          : t(deviceSystemI18nKey(item.system))
        : t("folder_list.this_device");
      return t("modal.data_folder_delete.plain_kept_item", {
        vault: item.vault,
        reason,
        device,
        path: shownPath(item.path),
      });
    }
    if (item.device && item.system) {
      const device = deviceName(item.device, item.system, loaded.devices, t);
      return t("modal.data_folder_delete.plain_kept_item_no_path_device", {
        vault: item.vault,
        reason,
        device,
      });
    }
    return t("modal.data_folder_delete.plain_kept_item_no_path", {
      vault: item.vault,
      reason,
    });
  };

  return {
    probe,
    probeError,
    retryProbe,
    mode,
    setMode,
    removeOutsideBackups,
    setRemoveOutsideBackups,
    confirm,
    setConfirm,
    unfinished,
    recordedMode,
    phrase,
    holdKey,
    canSubmit,
    submit,
    formatPlainKept,
  };
}
