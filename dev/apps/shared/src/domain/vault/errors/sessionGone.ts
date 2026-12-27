import { isRpcError } from "../../core-rpc/errors";
import { VAULT_ERROR_CODES } from "./codes";

/** Core holds no session of the vault: it closed, or ended with its drive. */
export function isVaultSessionGone(error: unknown): boolean {
  return (
    isRpcError(error) &&
    (error.code === VAULT_ERROR_CODES.VAULT_NOT_OPEN ||
      error.code === VAULT_ERROR_CODES.VAULT_DRIVE_LOST)
  );
}
