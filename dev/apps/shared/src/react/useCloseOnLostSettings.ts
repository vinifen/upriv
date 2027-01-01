import { useEffect, useRef } from "react";

/** Closes a window over the settings of a data folder that is gone; the Gate takes over. */
export function useCloseOnLostSettings(
  open: boolean,
  settingsOnDisk: boolean,
  onClose: () => void,
): void {
  const wereOnDisk = useRef(false);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    if (settingsOnDisk) wereOnDisk.current = true;
    else if (open && wereOnDisk.current) close.current();
  }, [open, settingsOnDisk]);
}
