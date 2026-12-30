import type { TooNewFile, TooNewFileKind } from "../too-new";
import { DATA_FOLDER_LIST_FILE } from "../data-folder/types";
import { loadingField } from "./loading";
import type { InfoField, InfoTranslate } from "./types";

/** Each file core reports as written by a newer Upriv, by its name on disk. */
const TOO_NEW_FILE_NAMES: Record<TooNewFileKind, string> = {
  data_folder_list: DATA_FOLDER_LIST_FILE,
  app_settings: "app_settings.toml",
  state: "state.json",
  groups: "vault_groups.toml",
  vault_settings: "vault_settings.toml",
  persistence: "persistence.json",
  header: "vault.header",
};

/**
 * The row Renamed files: how many files Upriv renamed aside because they did
 * not parse, with their names, or None. Loading while they are listed, a
 * dash when the listing failed.
 */
export function renamedFilesField(
  names: readonly string[] | null | "reading",
  t: InfoTranslate,
): InfoField {
  const label = t("modal.info.field.renamed_files");
  if (names === "reading") return loadingField("renamed_files", label);
  return {
    id: "renamed_files",
    label,
    value:
      names === null
        ? "—"
        : names.length === 0
          ? t("modal.info.value.renamed_files_none")
          : t("modal.info.value.renamed_files", { count: names.length, names: names.join(", ") }),
  };
}

/**
 * The row Unsupported file format: one line per file, with the number it holds
 * and the highest this Upriv reads, or None. Both header files of a vault read
 * as one line.
 */
export function tooNewFilesField(files: readonly TooNewFile[], t: InfoTranslate): InfoField {
  const lines = new Set(
    files.map((file) =>
      t("modal.info.value.too_new_file", {
        file: TOO_NEW_FILE_NAMES[file.file],
        version: file.formatVersion,
        max: file.readsUpTo,
      }),
    ),
  );
  return {
    id: "too_new_files",
    label: t("modal.info.field.too_new_files"),
    value: lines.size === 0 ? t("modal.info.value.too_new_files_none") : [...lines].join("\n"),
  };
}
