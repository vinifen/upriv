import { vaultConfigEditAllowed } from "../edit-policy/policy";
import type { VaultPipelineListStatus, VaultRow } from "../vault/types";

/**
 * Whether More options lists Import into vault…: the vault is closed
 * (`action.import_into`), or its own import into it runs and the item opens
 * that import's window again.
 */
export function vaultImportIntoMenuShown(
  vault: VaultRow,
  pipeline: VaultPipelineListStatus = {},
): boolean {
  if (pipeline.importIntoVaultIds?.includes(vault.id)) return true;
  return vaultConfigEditAllowed("action.import_into", vault, pipeline);
}
