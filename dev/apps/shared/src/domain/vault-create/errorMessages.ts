import type { I18nKey } from "../../i18n/catalog";
import { isRpcError } from "../core-rpc/errors";
import { VAULT_DISPLAY_NAME_MAX_LENGTH } from "../vault/constants";
import { VAULT_ERROR_CODES } from "../vault/errors/codes";
import { insufficientRamMessage, type ErrorMessage } from "../vault/errors/insufficientRam";
import { VAULT_ERROR_I18N_KEYS } from "../vault/errors/messages";
import { DISPLAY_NAME_ERROR_I18N_KEYS } from "../vault/errors/nameMessages";
import { DATA_FOLDER_ERROR_CODES } from "../data-folder/errors";
import { importSpaceShortMessage, parseImportBlocked } from "./importBlocked";
import type { CreateVaultValidationCode } from "./validate";

/** User-facing: maps wizard validation codes → i18n keys. Keep in sync with `locales/*.json`. */
export const CREATE_VAULT_ERROR_I18N_KEYS = {
  ...DISPLAY_NAME_ERROR_I18N_KEYS,
  duplicate: "vault.create.error.duplicate",
  source_missing: "vault.create.error.source_missing",
  import_file_missing: "vault.create.error.import_file_missing",
  import_zip_pending: "vault.create.error.import_zip_pending",
  import_zip_rejected: "vault.create.error.import_zip_rejected",
  import_file_too_new: "error.file_too_new",
  password_empty: "vault.create.error.password_empty",
  password_mismatch: "vault.create.error.password_mismatch",
  archive_password_empty: "vault.create.error.password_empty",
  archive_password_untested: "vault.create.error.password_not_validated",
  archive_password_wrong: "error.wrong_password",
  archive_password_test_error: "vault.create.error.archive_password_test_error",
  group_missing: "vault.create.error.group_missing",
  group_name_empty: "vault.create.error.group_name_empty",
  group_name_too_long: "vault.create.error.group_name_too_long",
  group_name_invalid: "vault.create.error.group_name_invalid",
  unlocked_folder_row_invalid: "folder_list.error.rows_invalid",
  unlocked_folder_unchosen: "modal.settings.field.unlocked_folder.unchosen",
  backup_folder_row_invalid: "folder_list.error.rows_invalid",
} as const satisfies Record<CreateVaultValidationCode, I18nKey>;

export type CreateVaultErrorI18nKey =
  (typeof CREATE_VAULT_ERROR_I18N_KEYS)[CreateVaultValidationCode];

export function createVaultErrorI18nKey(code: CreateVaultValidationCode): CreateVaultErrorI18nKey {
  return CREATE_VAULT_ERROR_I18N_KEYS[code];
}

/**
 * The message a wizard field shows for `code`. `testError` is why the `.7z`
 * password test could not tell, which `archive_password_test_error` shows.
 */
export function createVaultErrorMessage(
  code: CreateVaultValidationCode,
  testError: ErrorMessage | null = null,
): ErrorMessage {
  if (code === "archive_password_test_error" && testError) return testError;
  const key = CREATE_VAULT_ERROR_I18N_KEYS[code];
  if (code === "too_long" || code === "group_name_too_long") {
    return { key, params: { max: VAULT_DISPLAY_NAME_MAX_LENGTH } };
  }
  return { key };
}

/**
 * The files of a `.7z` that the data folder's drive cannot hold, as its
 * password test refuses them: the first by its path in the new vault, and how
 * many. `null` for any other error.
 */
function archiveTooLargeMessage(error: unknown): ErrorMessage | null {
  const blocked = parseImportBlocked(error);
  const first = blocked?.items[0];
  if (!blocked || !first || blocked.items.some((item) => item.reason !== "too_large")) {
    return null;
  }
  return blocked.count === 1
    ? { key: "vault.create.error.import_7z_too_large_one", params: { name: first.path } }
    : {
        key: "vault.create.error.import_7z_too_large",
        params: { name: first.path, count: String(blocked.count) },
      };
}

/**
 * Why a `.7z` password test could not tell whether the password opens the
 * file, as its field says it: a lack of room or of RAM with their sizes, the
 * files the drive cannot hold, or a file the test refuses or cannot read. The
 * test reads that file and nothing else, so damaged data and a read that
 * fails are the file's. Any other error reads as `key`, the key the app's
 * error map gives it.
 */
export function archiveTestErrorMessage(error: unknown, key: I18nKey): ErrorMessage {
  const detailed =
    importSpaceShortMessage(error) ??
    insufficientRamMessage(error) ??
    archiveTooLargeMessage(error);
  if (detailed) return detailed;
  if (isRpcError(error)) {
    if (error.code === VAULT_ERROR_CODES.IMPORT_ARCHIVE_INVALID) {
      return { key: "vault.create.error.import_7z_rejected" };
    }
    if (error.code === DATA_FOLDER_ERROR_CODES.IO_ERROR) {
      return { key: VAULT_ERROR_I18N_KEYS.import_archive_not_found };
    }
  }
  return { key };
}
