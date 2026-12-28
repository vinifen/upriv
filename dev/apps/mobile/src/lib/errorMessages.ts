import {
  errorDisplayI18nKey,
  isRpcError,
  sizedErrorMessage,
  type InsufficientRamOptions,
} from "@upriv/shared";
import type { I18nKey, I18nParams } from "@/i18n";

/** Android storage-access codes from Kotlin `SafDataFolder` / `toSafRpcError`, and the Documents step. */
const SAF_ERROR_I18N: Record<string, I18nKey> = {
  saf_not_ready: "modal.data_folder_setup.error_saf_not_ready",
  saf_unauthorized: "modal.data_folder_setup.error_saf_unauthorized",
  saf_invalid_tree: "modal.data_folder_setup.error_saf_unauthorized",
  saf_unreachable: "error.picked_folder_missing",
  documents_grant_rejected: "modal.data_folder_setup.documents_grant_rejected",
  unsupported_platform: "error.unsupported_platform",
};

/** Mobile error → i18n key (shared domain codes; no Electron bridge codes yet). */
export function mobileErrorI18nKey(
  error: unknown,
  fallback: I18nKey = "error.unexpected",
): I18nKey {
  if (isRpcError(error) && SAF_ERROR_I18N[error.code]) {
    return SAF_ERROR_I18N[error.code];
  }
  return errorDisplayI18nKey(error) ?? fallback;
}

/**
 * A mobile error as text: a refusal for lack of RAM names the memory it needs
 * and what is free; any other error reads as `mobileErrorI18nKey` says.
 */
export function mobileErrorText(
  error: unknown,
  t: (key: I18nKey, params?: I18nParams) => string,
  fallback: I18nKey = "error.unexpected",
  options?: InsufficientRamOptions,
): string {
  const message = sizedErrorMessage(error, mobileErrorI18nKey(error, fallback), options);
  return t(message.key, message.params);
}
