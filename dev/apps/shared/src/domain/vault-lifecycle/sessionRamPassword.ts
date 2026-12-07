/**
 * Renderer session-RAM password map.
 *
 * Holds the password from the unlock's submit until the open borrows it;
 * nothing keeps it after. The modal keeps what the user just typed so they
 * can retry.
 */

export function borrowSessionRamPassword(store: Map<string, string>, vaultId: string): string {
  const password = store.get(vaultId) ?? "";
  store.delete(vaultId);
  return password;
}
