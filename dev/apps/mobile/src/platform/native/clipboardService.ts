import type { ClipboardService } from "@upriv/shared";
import { rpcClipboardCheckExpired, rpcClipboardWriteSensitive } from "@/lib/rpc";

/** Native → `clipboard_write_sensitive` and `clipboard_check_expired`. */
export const nativeClipboardService: ClipboardService = {
  copyPassword(text) {
    return rpcClipboardWriteSensitive(text);
  },

  checkExpired() {
    return rpcClipboardCheckExpired();
  },
};
