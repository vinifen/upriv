import { useEffect } from "react";
import type { VaultWorkspaceAction, VaultWorkspaceState } from "../domain";

/**
 * Puts the cursor in the text of a file just made and named, so the person
 * writes at once. `focusEditor` answers whether that file's editor is on
 * screen: the wait goes on until it is, or until another tab is the active one.
 */
export function useWriteInNewFile(
  { writeInPath, activeTabPath }: Pick<VaultWorkspaceState, "writeInPath" | "activeTabPath">,
  dispatch: (action: VaultWorkspaceAction) => void,
  focusEditor: (path: string) => boolean,
): void {
  // On every render: the editor mounts when its text arrives, which no value here tells.
  useEffect(() => {
    if (writeInPath === null) return;
    if (writeInPath !== activeTabPath || focusEditor(writeInPath)) {
      dispatch({ type: "write_in", path: null });
    }
  });
}
