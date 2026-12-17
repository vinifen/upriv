import type { VaultBackupEntry } from "../backups";
import { backupVaultDisplayName, uniqueDisplayName } from "../vault/displayName";
import { createEmptyCreateVaultDraft } from "./defaults";
import type { CreateVaultDraft } from "./types";

/** Group that currently lists `vaultId`, if any. Membership is not inside the backup zip. */
export function groupIdContainingVault(
  groups: readonly { id: string; vaults: readonly string[] }[],
  vaultId: string,
): string | null {
  return groups.find((group) => group.vaults.includes(vaultId))?.id ?? null;
}

/**
 * The locator core reads a backup by (`parse_backup_import_path`):
 * `backup:<vault id>/<key>`, the vault whose backup it is and its key.
 */
function backupLocator(vaultId: string, key: string): string {
  return `backup:${vaultId}/${key}`;
}

/**
 * Seed for the create-vault wizard when the person picks a backup (a new
 * vault, never an in-place restore). Uses the backup's display name when it
 * has one, otherwise `<vault> backup`.
 */
export function createDraftFromBackup(
  backup: Pick<VaultBackupEntry, "key" | "fileName"> & { name?: string },
  sourceVaultId: string,
  sourceDisplayName: string,
  existingOrders: readonly number[],
  existingDisplayNames: readonly string[] = [],
  sourceGroupId?: string | null,
): CreateVaultDraft {
  const draft = createEmptyCreateVaultDraft(existingOrders);
  const customName = backup.name?.trim() ?? "";
  const displayName = customName
    ? uniqueDisplayName(customName, existingDisplayNames)
    : backupVaultDisplayName(sourceDisplayName, existingDisplayNames);
  const groupId = sourceGroupId?.trim() ?? "";

  return {
    ...draft,
    source: "import",
    importKind: "backup",
    importFileName: backup.fileName,
    importFilePath: backupLocator(sourceVaultId, backup.key),
    displayName,
    groupMode: groupId ? "existing" : "none",
    groupId,
  };
}
