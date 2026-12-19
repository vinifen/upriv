/**
 * Writes text that is no secret (a folder's path) to the clipboard as it is:
 * no sensitive mark and nothing clears it, unlike `copyFromVault` and
 * `copySensitivePassword`. Resolves false when the system refused it.
 */
export async function copyPlainText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
