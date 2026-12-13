import { DATA_FOLDER_ERROR_CODES, type DataFolderErrorCode } from "./errors";

/** User-facing i18n keys for data folder errors. */
export const DATA_FOLDER_ERROR_I18N_KEYS = {
  [DATA_FOLDER_ERROR_CODES.NOT_FOUND]: "modal.data_folder_setup.lost",
  [DATA_FOLDER_ERROR_CODES.UNRECOGNIZED]: "modal.data_folder_setup.error_unrecognized",
  [DATA_FOLDER_ERROR_CODES.UNAVAILABLE]: "modal.data_folder.unavailable",
  [DATA_FOLDER_ERROR_CODES.BUSY]: "modal.data_folder.blocked_vault_activity",
  [DATA_FOLDER_ERROR_CODES.UNREACHABLE]: "modal.data_folder_setup.error_unreachable",
  [DATA_FOLDER_ERROR_CODES.IO_ERROR]: "modal.data_folder_setup.error_io",
} as const;

export type DataFolderErrorI18nKey = (typeof DATA_FOLDER_ERROR_I18N_KEYS)[DataFolderErrorCode];

export function dataFolderErrorI18nKey(code: DataFolderErrorCode): DataFolderErrorI18nKey {
  return DATA_FOLDER_ERROR_I18N_KEYS[code];
}

/** True for a code this map turns into copy. */
export function isDataFolderMessageCode(code: string): code is DataFolderErrorCode {
  return code in DATA_FOLDER_ERROR_I18N_KEYS;
}
