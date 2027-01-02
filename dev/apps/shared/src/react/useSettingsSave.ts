import { useCallback, useEffect, useRef, useState } from "react";
import { useOperationLimit } from "./useOperationLimit";

export interface SettingsSaveOptions {
  /** Whose settings the open window shows (a vault's id), or `null` while it is closed. */
  windowKey: string | null;
  /** The data folder in use: with another one, what was saving or failed is not its own. */
  dataFolderEpoch: number;
  /** List toast. */
  onNotice: (message: string, durationMs?: number) => void;
  /** Why a save that passed its limit failed. */
  timedOut: string;
}

/** The save from inside its own work. */
export interface RunningSettingsSave<V> {
  /** False once it passed its limit or its data folder is gone: what comes late changes nothing. */
  waiting: () => boolean;
  /** The open window shows the settings being saved. */
  showing: () => boolean;
  /** They are `key`'s from here on, and these are their values: a vault took its new name. */
  rename: (key: string, values: V) => void;
}

export interface SettingsSaved {
  /** List toast, for a window closed meanwhile. */
  done: string;
  /** What the save has to say beyond that. */
  notice: string | null;
}

interface Kept<V> {
  key: string;
  values: V;
  /** `null` while the save runs; the reason once it failed. */
  failure: string | null;
}

/**
 * The save of a settings window, which stays open: its button says Saved until
 * the next edit, and what the save has to say shows in the window. The window
 * can close while it saves. The outcome is a list toast then, and the values
 * that did not save show again when the window opens.
 */
export function useSettingsSave<V>(options: SettingsSaveOptions) {
  const { windowKey, dataFolderEpoch } = options;
  const latest = useRef(options);
  latest.current = options;
  const running = useRef<{ keys: readonly string[] } | null>(null);
  const [kept, setKept] = useState<Kept<V> | null>(null);
  const [saved, setSaved] = useState<{ key: string; notice: string | null } | null>(null);
  const busy = kept !== null && kept.failure === null;
  const limit = useOperationLimit(busy);

  useEffect(() => {
    if (windowKey === null) setSaved(null);
  }, [windowKey]);

  useEffect(
    () => () => {
      running.current = null;
      setKept(null);
      setSaved(null);
    },
    [dataFolderEpoch],
  );

  const shows = (keys: readonly string[]) => {
    const { windowKey: shown } = latest.current;
    return shown !== null && keys.includes(shown);
  };

  useEffect(() => {
    const save = running.current;
    if (!limit.timedOut || !save) return;
    running.current = null;
    const { timedOut, onNotice } = latest.current;
    setKept((current) => current && { ...current, failure: timedOut });
    if (!shows(save.keys)) onNotice(timedOut);
  }, [limit.timedOut]);

  /** `explain` answers `null` for an error another part of the app tells. */
  const run = useCallback(
    (
      values: V,
      work: (save: RunningSettingsSave<V>) => Promise<SettingsSaved>,
      explain: (error: unknown) => string | null,
    ) => {
      const key = latest.current.windowKey;
      if (running.current || key === null) return;
      const save = { keys: [key] };
      running.current = save;
      setSaved(null);
      setKept({ key, values, failure: null });
      const waiting = () => running.current === save;
      const showing = () => shows(save.keys);
      const rename = (to: string, renamed: V) => {
        save.keys = [...save.keys, to];
        if (waiting()) setKept({ key: to, values: renamed, failure: null });
      };

      void work({ waiting, showing, rename }).then(
        ({ done, notice }) => {
          const { onNotice } = latest.current;
          if (!waiting()) {
            if (notice) onNotice(notice);
            return;
          }
          running.current = null;
          setKept(null);
          if (showing()) setSaved({ key: save.keys[save.keys.length - 1]!, notice });
          else if (notice) onNotice(`${done} ${notice}`, 8000);
          else onNotice(done);
        },
        (error: unknown) => {
          if (!waiting()) return;
          running.current = null;
          const failure = explain(error);
          setKept((current) => (current && failure !== null ? { ...current, failure } : null));
          if (failure !== null && !showing()) latest.current.onNotice(failure);
        },
      );
    },
    [],
  );

  /** An edit: that the last save went through, or why it failed, no longer fits the window. */
  const edited = useCallback(() => {
    setSaved(null);
    setKept((current) =>
      current && current.failure !== null && current.key === latest.current.windowKey
        ? null
        : current,
    );
  }, []);

  const shown = kept !== null && kept.key === windowKey ? kept : null;
  const landed = saved !== null && saved.key === windowKey ? saved : null;
  return {
    /** A save runs, of these settings or of others: one at a time. */
    busy,
    /** The settings the window shows are being saved: its fields wait. */
    saving: shown !== null && shown.failure === null,
    /** The save has run long enough to show. */
    slow: limit.visible,
    /** Why the last save of these settings failed. */
    failure: shown?.failure ?? null,
    /** The last save went through, and nothing was edited since. */
    saved: landed !== null,
    /** What that save has to say. */
    notice: landed?.notice ?? null,
    /** The values of a save that runs or failed, for the window that opens on them. */
    values: shown?.values ?? null,
    run,
    edited,
  };
}
