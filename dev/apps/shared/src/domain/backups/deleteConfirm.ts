/**
 * Phrase typed to delete backups: the vault ID, an underscore, and the
 * count, even for one (`notes_1`, `notes_3`). No vault ID holds an
 * underscore, so the count never runs into an ID that ends in a number.
 */
export function backupDeleteConfirmPhrase(vaultId: string, count: number): string {
  return `${vaultId.trim()}_${count}`;
}

export function matchesBackupDeleteConfirmation(
  input: string,
  vaultId: string,
  count: number,
): boolean {
  if (count <= 0) return false;
  return input.trim() === backupDeleteConfirmPhrase(vaultId, count);
}
