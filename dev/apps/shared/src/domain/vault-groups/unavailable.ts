import { isRpcError } from "../core-rpc/errors";
import { VAULT_ERROR_CODES } from "../vault/errors/codes";

/**
 * Why the groups did not load, which leaves every vault without its group
 * and the group fields off: a newer Upriv wrote them, or another error.
 */
export type VaultGroupsUnavailable = "too_new" | "failed";

export function vaultGroupsUnavailable(error: unknown): VaultGroupsUnavailable {
  return isRpcError(error) && error.code === VAULT_ERROR_CODES.FILE_TOO_NEW ? "too_new" : "failed";
}
