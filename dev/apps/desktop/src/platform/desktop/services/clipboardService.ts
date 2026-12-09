import type { ClipboardService } from "@upriv/shared";
import { rpcClipboardCheckExpired, rpcClipboardWriteSensitive } from "@/lib/rpc";

/** Desktop → daemon `clipboard_write_sensitive` and `clipboard_check_expired`. */
export const desktopClipboardService: ClipboardService = {
  copyPassword(text) {
    return rpcClipboardWriteSensitive(text);
  },

  checkExpired() {
    return rpcClipboardCheckExpired();
  },
};
