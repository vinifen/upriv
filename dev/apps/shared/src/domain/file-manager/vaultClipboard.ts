import { isRpcError } from "../core-rpc/errors";

/** Core's answer to a copy where it has no clipboard bridge (`vault_fs_clipboard_write`). */
export const CLIPBOARD_UNAVAILABLE = "clipboard_unavailable";

/**
 * A copy made in a vault's file manager. `marked` asks core to put the text
 * on the system clipboard with the system's sensitive mark, which the
 * vault's close clears while the clipboard still holds it. Only where core
 * has no clipboard bridge (`clipboard_unavailable`) does `plain` copy it,
 * unmarked. Any other failure rejects: a failed copy, never an unmarked one.
 */
export async function copyMarkedOrPlain(
  marked: () => Promise<void>,
  plain: () => Promise<void>,
): Promise<void> {
  try {
    await marked();
  } catch (error) {
    if (!isRpcError(error) || error.code !== CLIPBOARD_UNAVAILABLE) throw error;
    await plain();
  }
}
