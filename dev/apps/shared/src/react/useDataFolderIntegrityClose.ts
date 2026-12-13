import { useEffect, useRef } from "react";
import { shouldBumpDataFolderEpoch } from "../domain";

/**
 * A data folder lost mid-session (`data_folder_not_found`) and the phone's
 * grant codes: report to the Gate and close the caller modal. The in-memory
 * preferences reset to the defaults, and the Gate searches for a data folder
 * that answers. Not `io_error`.
 */
export function useDataFolderIntegrityClose(
  open: boolean,
  failure: unknown,
  report: (error: unknown) => Promise<void>,
  onClose: () => void,
): void {
  const handled = useRef(false);

  useEffect(() => {
    if (!open) {
      handled.current = false;
      return;
    }
    if (failure == null) return;
    if (!shouldBumpDataFolderEpoch(failure)) return;
    if (handled.current) return;
    handled.current = true;
    void report(failure).then(() => {
      onClose();
    });
  }, [failure, onClose, open, report]);
}
