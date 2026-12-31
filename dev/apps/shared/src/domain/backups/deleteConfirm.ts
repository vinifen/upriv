import { confirmsVaultId } from "../vault/vaultId";

/**
 * Phrase typed to delete backups: the vault ID, an underscore, and the
 * count, even for one (`notes_1`, `notes_3`).
 */
export function backupDeleteConfirmPhrase(vaultId: string, count: number): string {
  return `${vaultId.trim()}_${count}`;
}

export function matchesBackupDeleteConfirmation(
  input: string,
  vaultId: string,
  count: number,
): boolean {
  return count > 0 && confirmsVaultId(input, backupDeleteConfirmPhrase(vaultId, count));
}
