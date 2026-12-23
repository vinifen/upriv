import type { I18nKey } from "../../i18n/catalog";
import type { ErrorMessage } from "../vault/errors/insufficientRam";
import { createVaultErrorMessage } from "./errorMessages";
import {
  createVaultImportNeedsArchivePassword,
  createVaultMakesNewStore,
  importCopiesFolder,
  importSevenZipHasNoPassword,
  importsVaultCopy,
  importUnpacksSevenZip,
  importUnpacksZip,
} from "./importKind";
import type { CreateVaultDraft, ImportNote } from "./types";
import { validateCreateVaultStep } from "./validate";

/** A line the wizard shows about the chosen file or folder. */
export interface ImportLine extends ErrorMessage {
  /** In the warning tone: it says that files go in as they are, or that they stay readable outside. */
  warning: boolean;
}

const NOTE_KEYS: Record<ImportNote, I18nKey> = {
  several_vaults: "vault.create.option.import_several_vaults_note",
  data_folder: "vault.create.option.import_data_folder_note",
  vault_in_7z: "vault.create.option.import_7z_vault_note",
};

/** That what goes in as files holds a vault, and how to bring that vault in; `null` when it holds none. */
export function importNoteLine(draft: CreateVaultDraft): ImportLine | null {
  // An archive kept as one file, and a vault copied as it is, need no advice.
  const goesInAsFiles =
    importUnpacksSevenZip(draft) || importUnpacksZip(draft) || importCopiesFolder(draft);
  return draft.importNote && goesInAsFiles
    ? { key: NOTE_KEYS[draft.importNote], warning: true }
    : null;
}

/** What the Source step says about the chosen file or folder, once core has looked into it. */
export function importSourceLines(draft: CreateVaultDraft): ImportLine[] {
  if (draft.source !== "import") return [];
  const lines: ImportLine[] = [];
  if (importsVaultCopy(draft)) {
    if (draft.importLayout !== null) {
      lines.push(
        draft.importVaultName && draft.importCarriesSettings
          ? {
              key: "vault.create.option.import_vault_note",
              params: { name: draft.importVaultName },
              warning: false,
            }
          : { key: "vault.create.option.import_vault_plain_note", warning: false },
      );
    }
    if (draft.importSettingsTooNew) {
      lines.push({ key: "vault.create.keep_settings_too_new", warning: false });
    }
    return lines;
  }
  if (importUnpacksSevenZip(draft)) {
    lines.push({
      key: importSevenZipHasNoPassword(draft)
        ? "vault.create.option.import_7z_no_password"
        : "vault.create.option.import_7z_warn",
      warning: true,
    });
  } else if (importUnpacksZip(draft)) {
    lines.push({
      key:
        draft.importCarriesSettings && draft.importKeepSettings && draft.importLayout === "files"
          ? "vault.create.option.import_plain_zip_note"
          : "vault.create.option.import_files_zip_note",
      warning: true,
    });
  } else if (importCopiesFolder(draft)) {
    lines.push({ key: "vault.create.option.import_folder_note", warning: false });
  }
  const note = importNoteLine(draft);
  return note ? [...lines, note] : lines;
}

/** What the Password step starts with: which password it asks for, or why it asks for none. */
export function createVaultPasswordIntro(draft: CreateVaultDraft): ErrorMessage {
  if (importsVaultCopy(draft)) return { key: "vault.create.password_import_copy_intro" };
  if (!createVaultMakesNewStore(draft)) {
    // Core is still looking into it, or could not: the Source step says so too.
    const [problem = "import_unreadable"] = validateCreateVaultStep("source", draft, []);
    return createVaultErrorMessage(problem);
  }
  if (createVaultImportNeedsArchivePassword(draft)) {
    return { key: "vault.create.password_import_intro" };
  }
  if (importSevenZipHasNoPassword(draft)) {
    return { key: "vault.create.option.import_7z_no_password" };
  }
  if (importUnpacksZip(draft)) return { key: "vault.create.password_files_intro" };
  return {
    key:
      draft.source === "import"
        ? "vault.create.password_wrap_intro"
        : "vault.create.password_scratch_intro",
  };
}
