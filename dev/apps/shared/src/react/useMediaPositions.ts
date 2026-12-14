import { useCallback, useEffect, useRef } from "react";
import type { VaultWorkspaceAction, VaultWorkspaceState } from "../domain";

/**
 * How far a player moves, in seconds, before where it is goes into the
 * workspace while it plays: what a quit or a crash can lose of it.
 */
export const MEDIA_POSITION_SAVE_STEP_SECONDS = 10;

/** Where a player is, for the file's stamp then. */
interface KeptPosition {
  readonly stamp: string;
  readonly seconds: number;
  /** Where the workspace has the file, in whole seconds, as this hook last put or found it. */
  readonly saved: number;
}

/** Seconds from the start; anything that is not a number past the start is the start. */
function secondsIn(seconds: number): number {
  return Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
}

/**
 * Where each audio or video file was, so its tab goes on from there, in this
 * session or a later one. A player says where it is often; that stays in RAM
 * while its tab is open, with the file's stamp, so a file that changed since
 * starts at the start. The workspace, which the vault keeps as
 * `.upriv-workspace.json`, takes it in whole seconds: each
 * {@link MEDIA_POSITION_SAVE_STEP_SECONDS} the player moves, at the start (a
 * file that ended), and from `saveMediaPosition` (a pause, a player that
 * goes) and `saveMediaPositions` (before the layout is written on a dismiss
 * or a close). A tab with nothing in RAM starts where the workspace
 * has its file. A save names only a file the workspace knows, an open tab or
 * a file it holds a state for, so a file renamed or deleted under its player
 * never comes back under its old path.
 */
export function useMediaPositions(
  workspace: Pick<VaultWorkspaceState, "openTabs" | "fileStates">,
  dispatch: (action: VaultWorkspaceAction) => void,
  layoutGeneration = 0,
) {
  const kept = useRef(new Map<string, KeptPosition>());
  // Read during render, so a player mounted by this render starts where the workspace has it.
  const latest = useRef({ workspace, dispatch });
  latest.current = { workspace, dispatch };

  useEffect(() => {
    kept.current.clear();
  }, [layoutGeneration]);

  useEffect(() => {
    const open = new Set(workspace.openTabs);
    for (const path of [...kept.current.keys()]) {
      if (!open.has(path)) kept.current.delete(path);
    }
  }, [workspace.openTabs]);

  /** Puts `seconds` in the workspace for `path`, when the workspace knows that file. */
  const put = useCallback((path: string, position: KeptPosition, seconds: number) => {
    const { workspace: now, dispatch: send } = latest.current;
    if (!now.openTabs.includes(path) && now.fileStates[path] === undefined) return;
    send({ type: "set_file_media_position", path, seconds });
    kept.current.set(path, { ...position, saved: seconds });
  }, []);

  const mediaPosition = useCallback((path: string, stamp: string): number => {
    const position = kept.current.get(path);
    if (position) return position.stamp === stamp ? position.seconds : 0;
    return latest.current.workspace.fileStates[path]?.mediaPosition ?? 0;
  }, []);

  const keepMediaPosition = useCallback(
    (path: string, stamp: string, seconds: number) => {
      const { workspace: now } = latest.current;
      if (!now.openTabs.includes(path) && now.fileStates[path] === undefined) return;
      const saved = kept.current.get(path)?.saved ?? now.fileStates[path]?.mediaPosition ?? 0;
      const position = { stamp, seconds: secondsIn(seconds), saved };
      kept.current.set(path, position);
      const whole = Math.floor(position.seconds);
      if (whole === 0 ? saved !== 0 : Math.abs(whole - saved) >= MEDIA_POSITION_SAVE_STEP_SECONDS) {
        put(path, position, whole);
      }
    },
    [put],
  );

  const saveMediaPosition = useCallback(
    (path: string) => {
      const position = kept.current.get(path);
      if (position) put(path, position, Math.floor(position.seconds));
    },
    [put],
  );

  const saveMediaPositions = useCallback(() => {
    for (const path of [...kept.current.keys()]) saveMediaPosition(path);
  }, [saveMediaPosition]);

  return { mediaPosition, keepMediaPosition, saveMediaPosition, saveMediaPositions };
}
