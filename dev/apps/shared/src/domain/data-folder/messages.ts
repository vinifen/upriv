import type { I18nKey } from "../../i18n/catalog";
import { isRpcError } from "../core-rpc/errors";
import { vaultErrorI18nKey } from "../vault";
import {
  DATA_FOLDER_ERROR_CODES,
  dataFolderDeleteIncompleteLeft,
  dataFolderDeleteRefusedDetails,
  type DataFolderErrorCode,
} from "./errors";
import type { DataFolderDeleteOutcome } from "./types";

/** User-facing i18n keys for data folder errors. */
export const DATA_FOLDER_ERROR_I18N_KEYS = {
  [DATA_FOLDER_ERROR_CODES.NOT_FOUND]: "modal.data_folder_setup.lost",
  [DATA_FOLDER_ERROR_CODES.UNRECOGNIZED]: "modal.data_folder_setup.error_unrecognized",
  [DATA_FOLDER_ERROR_CODES.UNAVAILABLE]: "modal.data_folder.unavailable",
  [DATA_FOLDER_ERROR_CODES.BUSY]: "modal.data_folder.blocked_vault_activity",
  [DATA_FOLDER_ERROR_CODES.UNREACHABLE]: "modal.data_folder_setup.error_unreachable",
  [DATA_FOLDER_ERROR_CODES.DELETING]: "modal.data_folder_delete.error_deleting",
  [DATA_FOLDER_ERROR_CODES.EXPLICIT]: "modal.data_folder_delete.error_explicit",
  [DATA_FOLDER_ERROR_CODES.DELETE_CHANGED]: "modal.data_folder_delete.error_changed",
  [DATA_FOLDER_ERROR_CODES.DELETE_BUSY]: "modal.data_folder_delete.error_busy",
  [DATA_FOLDER_ERROR_CODES.DELETE_REFUSED]: "modal.data_folder_delete.error_busy",
  [DATA_FOLDER_ERROR_CODES.DELETE_INCOMPLETE]: "modal.data_folder_delete.error_incomplete_one",
  [DATA_FOLDER_ERROR_CODES.DISK_READ_ONLY]: "error.disk_read_only",
  [DATA_FOLDER_ERROR_CODES.FILE_IN_USE]: "error.file_in_use",
  [DATA_FOLDER_ERROR_CODES.IO_ERROR]: "modal.data_folder_setup.error_io",
} as const satisfies Record<DataFolderErrorCode, I18nKey>;

export type DataFolderErrorI18nKey = (typeof DATA_FOLDER_ERROR_I18N_KEYS)[DataFolderErrorCode];

export function dataFolderErrorI18nKey(code: DataFolderErrorCode): DataFolderErrorI18nKey {
  return DATA_FOLDER_ERROR_I18N_KEYS[code];
}

/** True for a code this map turns into copy. */
export function isDataFolderMessageCode(code: string): code is DataFolderErrorCode {
  return code in DATA_FOLDER_ERROR_I18N_KEYS;
}

type Translate = (key: I18nKey, vars?: Record<string, string | number>) => string;

/**
 * Format rich data-folder delete errors that carry structured `details`
 * (`data_folder_delete_refused`, `data_folder_delete_incomplete`). Returns
 * `null` for all other errors so callers fall back to standard mapping.
 */
export function formatDataFolderDeleteError(error: unknown, t: Translate): string | null {
  const refused = dataFolderDeleteRefusedDetails(error);
  if (refused) {
    const reasonKey = vaultErrorI18nKey(refused.reason);
    const reasonText = reasonKey ? t(reasonKey) : refused.reason;
    return t("modal.data_folder_delete.error_refused", {
      vault: refused.vault,
      reason: reasonText,
    });
  }
  const left = dataFolderDeleteIncompleteLeft(error);
  if (left !== null) {
    return left === 1
      ? t("modal.data_folder_delete.error_incomplete_one")
      : t("modal.data_folder_delete.error_incomplete", { count: left });
  }
  if (isRpcError(error) && isDataFolderMessageCode(error.code)) {
    return t(dataFolderErrorI18nKey(error.code));
  }
  return null;
}

/** Format the completion toast after a data folder delete succeeds. */
export function formatDataFolderDeletedToast(
  outcome: Pick<DataFolderDeleteOutcome, "outsideKept" | "plainKept">,
  t: Translate,
): string {
  const parts = [t("toast.data_folder_deleted")];
  if (outcome.outsideKept) {
    parts.push(t("toast.data_folder_deleted_outside_kept"));
  }
  if (outcome.plainKept === 1) {
    parts.push(t("toast.data_folder_deleted_plain_kept_one"));
  } else if (outcome.plainKept > 1) {
    parts.push(t("toast.data_folder_deleted_plain_kept", { count: outcome.plainKept }));
  }
  return parts.join(" ");
}
