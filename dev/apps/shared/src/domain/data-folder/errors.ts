import { RpcError, isRpcError } from "../core-rpc/errors";

/**
 * Data folder wire codes from upriv-core. Keep in sync with `upriv-rpc`
 * `map_core_err` and locales.
 *
 * `io_error` is **transport** (disk full, permission on a valid root) — not case B.
 */
export const DATA_FOLDER_ERROR_CODES = {
  NOT_FOUND: "data_folder_not_found",
  /**
   * The folder holds an entry named `.upriv` that is not a folder: it is not
   * Upriv's, so no data folder is made beside it (not case B).
   */
  UNRECOGNIZED: "data_folder_unrecognized",
  /** The folder the list selects cannot hold a data folder now (`details.reason`). */
  UNAVAILABLE: "data_folder_unavailable",
  /** A vault is busy: the data folder in use cannot change (not case B). */
  BUSY: "data_folder_switch_busy",
  /** A phone's data folder answered that its drive is away, mid-operation. */
  UNREACHABLE: "data_folder_unreachable",
  IO_ERROR: "io_error",
} as const;

export type DataFolderErrorCode =
  (typeof DATA_FOLDER_ERROR_CODES)[keyof typeof DATA_FOLDER_ERROR_CODES];

/** A phone lost the grant of its data folder's tree. */
const SAF_DATA_FOLDER_GONE_CODES = new Set(["saf_unauthorized", "saf_invalid_tree"]);

/**
 * Mid-session case B (the data folder is gone): the Gate must resolve again.
 * Transport `io_error` and case C (`vault_not_found`) do **not** bump the
 * epoch. A lost phone grant and an unreachable data folder bump it too.
 */
export function shouldBumpDataFolderEpoch(error: unknown): boolean {
  if (!isRpcError(error)) return false;
  if (error.code === DATA_FOLDER_ERROR_CODES.NOT_FOUND) return true;
  if (error.code === DATA_FOLDER_ERROR_CODES.UNREACHABLE) return true;
  return SAF_DATA_FOLDER_GONE_CODES.has(error.code);
}

/**
 * The data folder in use is gone (case B): the in-memory preferences reset,
 * and the Gate resolves again. The selection stays, so the Gate shows the
 * list while a search looks for a data folder that answers.
 */
export function isDataFolderGoneError(error: unknown): boolean {
  if (!isRpcError(error)) return false;
  return (
    error.code === DATA_FOLDER_ERROR_CODES.NOT_FOUND || SAF_DATA_FOLDER_GONE_CODES.has(error.code)
  );
}

/** Wire error for mid-session missing `.upriv` (toast `modal.data_folder_setup.lost`). */
export function dataFolderGoneRpcError(): RpcError {
  return new RpcError(DATA_FOLDER_ERROR_CODES.NOT_FOUND, "data folder gone");
}
