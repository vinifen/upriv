import { useCallback, useRef } from "react";
import {
  fileBaseName,
  fileNameErrorI18nKey,
  getParentPath,
  isInternalVaultFileName,
  persistLogicalFileName,
  validateFileName,
  type VaultWorkspaceAction,
} from "../domain";
import type { I18nKey } from "../i18n/catalog";
import type { VaultFileSystemService } from "../services";

export interface UseRenameCommitOptions {
  vaultId: string;
  fs: Pick<VaultFileSystemService, "listFolders" | "renamePath">;
  dispatch: (action: VaultWorkspaceAction) => void;
  /** Show the tree core holds now, with what was open at a key of `map` at its value. */
  remapTree: (map: Record<string, string>) => Promise<void>;
  /** Say why a name was not taken. */
  toast: (key: I18nKey) => void;
}

/**
 * Give the row at `path` the name typed in its field, which closes once core
 * answered. With `thenWrite`, the cursor then goes to that file's text.
 */
export function useRenameCommit({
  vaultId,
  fs,
  dispatch,
  remapTree,
  toast,
}: UseRenameCommitOptions): (path: string, typed: string, thenWrite?: boolean) => void {
  const runningRef = useRef<string | null>(null);

  return useCallback(
    (path, typed, thenWrite = false) => {
      // Enter sends the name, and so does the blur that follows it.
      if (runningRef.current === path) return;

      let named = path;
      const rename = async (): Promise<I18nKey | null> => {
        const name = persistLogicalFileName(typed);
        if (isInternalVaultFileName(name)) return "modal.file_manager.toast.rename_reserved";
        const error = validateFileName(name);
        if (error) return fileNameErrorI18nKey(error);
        const current = fileBaseName(path);
        if (current === name) return null;
        const listed = await fs.listFolders(vaultId, [getParentPath(path)]);
        const siblings = listed.folders[0]?.children ?? [];
        if (siblings.some((sibling) => sibling.name === name)) {
          return fileNameErrorI18nKey("duplicate");
        }
        const renamed = await fs.renamePath(vaultId, path, name);
        if (!renamed) return "modal.file_manager.toast.rename_failed";
        named = renamed;
        await remapTree({ [path]: renamed });
        return null;
      };

      runningRef.current = path;
      void rename()
        .catch((): I18nKey => "modal.file_manager.toast.rename_failed")
        .then((refused) => {
          runningRef.current = null;
          if (refused) toast(refused);
          dispatch({ type: "cancel_rename" });
          if (thenWrite && !refused) dispatch({ type: "write_in", path: named });
        });
    },
    [dispatch, fs, remapTree, toast, vaultId],
  );
}
