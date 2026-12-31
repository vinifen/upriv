import type { I18nKey } from "../../i18n/catalog";
import { isRpcError } from "../core-rpc/errors";
import { dataFolderExportErrorI18nKey, isDataFolderExportErrorCode } from "../data-folder-export";
import { isJobErrorCode, jobErrorI18nKey } from "../jobs";
import { isVaultPipelineError } from "../vault-lifecycle/errors/codes";
import { vaultPipelineErrorI18nKey } from "../vault-lifecycle/errors/messages";
import { isVaultErrorCode, VAULT_ERROR_CODES, vaultErrorI18nKey } from "../vault";
import { isDataFolderMessageCode, dataFolderErrorI18nKey } from "../data-folder/messages";

/** The reasons of a wire code that have a text of their own. */
const REASON_I18N_KEYS: Readonly<Record<string, Readonly<Record<string, I18nKey>>>> = {
  [VAULT_ERROR_CODES.PLAIN_FOLDER_UNREACHABLE]: { too_new: "error.plain_folder_too_new" },
  [VAULT_ERROR_CODES.PLAIN_DESTINATION_INVALID]: {
    another_vault: "error.plain_destination_another_vault",
  },
};

/** The text of the `reason` an error's details carry, when it has one. */
function reasonI18nKey(code: string, details: unknown): I18nKey | undefined {
  const reason =
    typeof details === "object" && details !== null
      ? (details as Record<string, unknown>).reason
      : undefined;
  return typeof reason === "string" ? REASON_I18N_KEYS[code]?.[reason] : undefined;
}

/**
 * Maps a caught error to an i18n key for user-facing UI.
 * Pipeline / vault / data folder wire codes — not protocol/bridge-only `RpcError`s.
 * Returns `null` for internal/log-only errors — log `error.message` (English) instead.
 */
export function errorDisplayI18nKey(error: unknown): I18nKey | null {
  if (isRpcError(error) && error.code === "log_file_too_large") {
    return "toast.logs_file_too_large";
  }
  if (isRpcError(error) && error.code === "internal_error") {
    return "error.internal";
  }
  if (isRpcError(error) && error.code === "not_implemented") {
    return "error.not_implemented";
  }
  if (isRpcError(error) && error.code === "open_path_failed") {
    return "modal.file_manager.toast.open_system_failed";
  }
  if (isRpcError(error) && error.code === "open_terminal_failed") {
    return "modal.file_manager.toast.open_terminal_failed";
  }
  if (isVaultPipelineError(error)) return vaultPipelineErrorI18nKey(error.code);
  if (isRpcError(error) && isVaultErrorCode(error.code)) {
    return reasonI18nKey(error.code, error.details) ?? vaultErrorI18nKey(error.code);
  }
  if (isRpcError(error) && isDataFolderExportErrorCode(error.code)) {
    return dataFolderExportErrorI18nKey(error.code);
  }
  if (isRpcError(error) && isJobErrorCode(error.code)) return jobErrorI18nKey(error.code);
  if (isRpcError(error) && isDataFolderMessageCode(error.code)) {
    return dataFolderErrorI18nKey(error.code);
  }
  return null;
}
