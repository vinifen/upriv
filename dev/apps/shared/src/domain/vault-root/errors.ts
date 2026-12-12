import { RpcError, isRpcError } from "../core-rpc/errors";

/**
 * Data folder wire codes from upriv-core. Keep in sync with `upriv-rpc`
 * `map_core_err` and locales.
 *
 * `io_error` is **transport** (disk full, permission on a valid root) — not case B.
 */
export const VAULT_ROOT_ERROR_CODES = {
  NOT_FOUND: "vault_root_not_found",
  /**
   * The folder holds an entry named `.upriv` that is not a folder: it is not
   * Upriv's, so no data folder is made beside it (not case B).
   */
  UNRECOGNIZED: "vault_root_unrecognized",
  /** The folder the list selects cannot hold a data folder now (`details.reason`). */
  UNAVAILABLE: "data_folder_unavailable",
  /** A vault is busy: the data folder in use cannot change (not case B). */
  BUSY: "vault_root_busy",
  /** A phone's data folder answered that its drive is away, mid-operation. */
  UNREACHABLE: "vault_root_unreachable",
  IO_ERROR: "io_error",
} as const;

export type VaultRootErrorCode =
  (typeof VAULT_ROOT_ERROR_CODES)[keyof typeof VAULT_ROOT_ERROR_CODES];

/** A phone lost the grant of its data folder's tree. */
const SAF_VAULT_ROOT_GONE_CODES = new Set(["saf_unauthorized", "saf_invalid_tree"]);

/**
 * Mid-session case B (the data folder is gone): the Gate must resolve again.
 * Transport `io_error` and case C (`vault_not_found`) do **not** bump the
 * epoch. A lost phone grant and an unreachable data folder bump it too.
 */
export function shouldBumpVaultRootEpoch(error: unknown): boolean {
  if (!isRpcError(error)) return false;
  if (error.code === VAULT_ROOT_ERROR_CODES.NOT_FOUND) return true;
  if (error.code === VAULT_ROOT_ERROR_CODES.UNREACHABLE) return true;
  return SAF_VAULT_ROOT_GONE_CODES.has(error.code);
}

/**
 * The data folder in use is gone (case B): the in-memory preferences reset,
 * and the Gate resolves again. The selection stays, so the Gate shows the
 * list while a search looks for a data folder that answers.
 */
export function isVaultRootGoneError(error: unknown): boolean {
  if (!isRpcError(error)) return false;
  return (
    error.code === VAULT_ROOT_ERROR_CODES.NOT_FOUND || SAF_VAULT_ROOT_GONE_CODES.has(error.code)
  );
}

/** Wire error for mid-session missing `.upriv` (toast `modal.vault_root_setup.lost`). */
export function vaultRootGoneRpcError(): RpcError {
  return new RpcError(VAULT_ROOT_ERROR_CODES.NOT_FOUND, "data folder gone");
}
