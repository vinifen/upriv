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
  /** The folder to open cannot hold a data folder now (`details.reason`). */
  UNAVAILABLE: "data_folder_unavailable",
  /** A vault is busy: the data folder in use cannot change (not case B). */
  BUSY: "data_folder_switch_busy",
  /** A phone's data folder answered that its drive is away, mid-operation. */
  UNREACHABLE: "data_folder_unreachable",
  /** `.upriv/deleting.json` marks an in-progress or interrupted delete. */
  DELETING: "data_folder_deleting",
  /** `UPRIV_DATA_FOLDER` is set, so data folder delete is unavailable. */
  EXPLICIT: "data_folder_explicit",
  DELETE_CHANGED: "data_folder_delete_changed",
  /** Open vaults or running work block starting a data folder delete. */
  DELETE_BUSY: "data_folder_delete_busy",
  /** Another running Upriv holds a vault lock (`details.vault`, `details.reason`). */
  DELETE_REFUSED: "data_folder_delete_refused",
  /** Disk could not remove every item (`details.left`); mark stays for Continue. */
  DELETE_INCOMPLETE: "data_folder_delete_incomplete",
  /** The disk takes no writes at all: the data folder's, or an export folder's. */
  DISK_READ_ONLY: "disk_read_only",
  /** Windows: another program held a file Upriv had to rename. */
  FILE_IN_USE: "file_in_use",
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
 * and the Gate resolves again. It stays the one to open, so the Gate shows
 * the list while a search looks for a data folder that answers.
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

/** Details of `data_folder_delete_refused`: the blocking vault's display name and refusal reason. */
export function dataFolderDeleteRefusedDetails(
  error: unknown,
): { vault: string; reason: string } | null {
  if (!isRpcError(error) || error.code !== DATA_FOLDER_ERROR_CODES.DELETE_REFUSED) return null;
  if (typeof error.details !== "object" || error.details === null) return null;
  const details = error.details as Record<string, unknown>;
  if (typeof details.vault !== "string" || typeof details.reason !== "string") return null;
  return { vault: details.vault, reason: details.reason };
}

/** Count of remaining items carried by `data_folder_delete_incomplete`. */
export function dataFolderDeleteIncompleteLeft(error: unknown): number | null {
  if (!isRpcError(error) || error.code !== DATA_FOLDER_ERROR_CODES.DELETE_INCOMPLETE) return null;
  if (typeof error.details !== "object" || error.details === null) return null;
  const left = (error.details as Record<string, unknown>).left;
  return typeof left === "number" && Number.isFinite(left) && left > 0 ? Math.floor(left) : null;
}
