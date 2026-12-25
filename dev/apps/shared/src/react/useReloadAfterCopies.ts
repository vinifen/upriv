import { useEffect, useRef } from "react";

/**
 * Read the vault list again once the last copy of encrypted files this window
 * runs (an export, a backup) ends: that answer carries core's notice when the
 * disk could not read part of them.
 */
export function useReloadAfterCopies(copying: boolean, reload: () => void): void {
  const reloadRef = useRef(reload);
  reloadRef.current = reload;
  const wasCopyingRef = useRef(copying);
  useEffect(() => {
    if (wasCopyingRef.current && !copying) reloadRef.current();
    wasCopyingRef.current = copying;
  }, [copying]);
}
