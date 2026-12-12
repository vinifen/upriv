import type { TooNewFile, TooNewFileKind } from "./types";

/** True while `files` holds a file of kind `file`. */
export function holdsTooNew(files: readonly TooNewFile[], file: TooNewFileKind): boolean {
  return files.some((one) => one.file === file);
}

/**
 * True while `files` holds a file of the data folder in use: the vault list's
 * banner. The data folder list is the app home's, and its windows say so.
 */
export function dataFolderTooNew(files: readonly TooNewFile[]): boolean {
  return files.some((one) => one.file !== "data_folder_list");
}
