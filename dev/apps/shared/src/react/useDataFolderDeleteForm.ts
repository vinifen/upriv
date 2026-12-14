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
import { useDataFolderDelete, type DataFolderDeleteTarget } from "./DataFolderDeleteContext";

export type DataFolderDeleteModalTarget = Omit<DataFolderDeleteTarget, "inUse" | "confirmation"> & {
  label: string;
};

interface DeleteFormOptions {
  target: DataFolderDeleteModalTarget;
  dataFolder: Pick<DataFolderService, "deleteProbe">;
  t: ListTranslate;
  idle: boolean;
  /** Android grants can alias the active folder, so every target requires idle vaults. */
  requireIdle: boolean;
  dataFolderExporting: boolean;
  onStartDelete?: () => void;
  onStartInUse?: () => void;
  onClose: () => void;
}

const PLAIN_REASON_KEYS: Record<DataFolderPlainKeptWarning["reason"], I18nKey> = {
  elsewhere: "modal.data_folder_delete.plain_reason.elsewhere",
  away: "modal.data_folder_delete.plain_reason.away",
  too_new: "modal.data_folder_delete.plain_reason.too_new",
  unreadable: "modal.data_folder_delete.plain_reason.unreadable",
};

/** Probe a saved choice and confirm either a fresh delete or the recorded one. */
export function useDataFolderDeleteForm({
  target,
  dataFolder,
  t,
  idle,
  requireIdle,
  dataFolderExporting,
  onStartDelete,
  onStartInUse,
  onClose,
}: DeleteFormOptions) {
  const { running, deleteNowOffered, start, subscribeFinished } = useDataFolderDelete();

  const [probe, setProbe] = useState<DataFolderDeleteProbe | null>(null);
  const [probeError, setProbeError] = useState<unknown>(null);
  const [probeAttempt, setProbeAttempt] = useState(0);
  const [mode, setMode] = useState<DeleteMode>(DEFAULT_DELETE_MODE);
  const [removeOutsideBackups, setRemoveOutsideBackups] = useState(false);
  const [confirm, setConfirm] = useState("");

  const thisRunning = running && running.target.row === target.row ? running : null;
  const otherRunning = running && running.target.row !== target.row ? running : null;
  const thisRunningRef = useRef(thisRunning);
  thisRunningRef.current = thisRunning;

  const retryProbe = useCallback(() => {
    setProbe(null);
    setProbeError(null);
    setProbeAttempt((n) => n + 1);
  }, []);

  useEffect(() => {
    if (thisRunningRef.current) return;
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
        setRemoveOutsideBackups(false);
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

  useEffect(
    () =>
      subscribeFinished((event) => {
        if (event.target.row !== target.row) return;
        if (event.kind === "done") {
          onClose();
        } else if (event.kind === "failed" && !event.target.inUse) {
          retryProbe();
        }
      }),
    [onClose, retryProbe, subscribeFinished, target.row],
  );

  const unfinished = probe !== null && probe.recorded !== null;
  const recordedMode = probe?.recorded ?? DEFAULT_DELETE_MODE;
  const phrase = probe ? dataFolderDeleteConfirmPhrase(probe) : "";
  const holdKey: I18nKey | null =
    otherRunning !== null || dataFolderExporting
      ? "modal.data_folder_delete.hold_job"
      : !idle && (requireIdle || probe?.inUse)
        ? "modal.data_folder_delete.hold_busy"
        : null;

  const canSubmit =
    !thisRunning && probe !== null && holdKey === null && (unfinished || confirm.trim() === phrase);

  const submit = () => {
    if (!canSubmit || !probe) return;
    const chosenMode = unfinished ? recordedMode : mode;
    const chosenOutside = unfinished
      ? probe.recordedOutsideBackups
      : probe.hasOutsideBackups && removeOutsideBackups;
    onStartDelete?.();
    const started = start(
      {
        row: target.row,
        rowPath: target.rowPath,
        confirmation: probe.confirmation,
        inUse: probe.inUse,
        fromGate: target.fromGate,
      },
      chosenMode,
      chosenOutside,
      false,
    );
    if (!started) return;
    setConfirm("");
    if (probe.inUse) {
      onStartInUse?.();
      onClose();
    }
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
        path: item.path,
      });
    }
    if (item.device && item.system) {
      const device = deviceName(item.device, item.system, loaded.devices, t);
      return `${item.vault} — ${reason} (${device})`;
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
    thisRunning,
    deleteNowOffered,
    unfinished,
    recordedMode,
    phrase,
    holdKey,
    canSubmit,
    submit,
    formatPlainKept,
  };
}
