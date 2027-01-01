import { useCallback, useEffect, useRef, useState } from "react";
import { shouldBumpDataFolderEpoch } from "../domain";
import type { I18nKey } from "../i18n/catalog";
import type { I18nParams } from "../i18n/types";
import { useOperationLimit } from "./useOperationLimit";

export interface WindowSaveOptions {
  /** What the window is open for (a group's id), or `null` while it is closed. */
  windowKey: string | null;
  onClose: () => void;
  /** List toast. */
  onNotice: (message: string) => void;
  t: (key: I18nKey, params?: I18nParams) => string;
  errorKey: (error: unknown) => I18nKey;
  /** The data folder is gone: the Gate takes over. */
  onDataFolderLost: (error: unknown) => void;
  /** The wait ended at its limit, so the list drops the late answer too. */
  onTimeout?: () => void;
}

/**
 * The save of a window that does one thing. It closes the window and says so in
 * a list toast; a failure stays in the window with what was typed. The window
 * can close while it saves, and then the toast says how it ended.
 */
export function useWindowSave(options: WindowSaveOptions) {
  const { windowKey } = options;
  const latest = useRef(options);
  latest.current = options;
  /** The save the open window waits for; one whose window closed is no longer here. */
  const shownSave = useRef<{ timedOut: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const limit = useOperationLimit(busy);

  useEffect(
    () => () => {
      shownSave.current = null;
      setBusy(false);
      setFailure(null);
    },
    [windowKey],
  );

  useEffect(() => {
    const save = shownSave.current;
    if (!limit.timedOut || !save) return;
    save.timedOut = true;
    shownSave.current = null;
    setBusy(false);
    setFailure(latest.current.t("error.operation_timed_out"));
    latest.current.onTimeout?.();
  }, [limit.timedOut]);

  const run = useCallback((work: () => Promise<void>, saved: string) => {
    if (shownSave.current) return;
    const save = { timedOut: false };
    shownSave.current = save;
    setBusy(true);
    setFailure(null);

    const end = () => {
      const showing = shownSave.current === save;
      if (showing) {
        shownSave.current = null;
        setBusy(false);
      }
      return showing;
    };
    void work().then(
      () => {
        if (save.timedOut) return;
        if (end()) latest.current.onClose();
        latest.current.onNotice(saved);
      },
      (error: unknown) => {
        if (save.timedOut) return;
        const showing = end();
        const { onClose, onNotice, onDataFolderLost, t, errorKey } = latest.current;
        if (shouldBumpDataFolderEpoch(error)) {
          if (showing) onClose();
          onDataFolderLost(error);
          return;
        }
        const reason = t(errorKey(error));
        if (showing) setFailure(reason);
        else onNotice(reason);
      },
    );
  }, []);

  const clearFailure = useCallback(() => setFailure(null), []);

  return {
    busy,
    /** The save has run long enough to show. */
    slow: limit.visible,
    failure,
    clearFailure,
    run,
  };
}
