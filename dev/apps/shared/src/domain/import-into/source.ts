import type { I18nKey } from "../../i18n/catalog";
import { portableName } from "../file-tree/portableName";
import { uniqueFolderName, uniqueName } from "../file-tree/treeOps";
import type { JobProgressCopy } from "../jobs/progress";

/** The import window while its import runs: it measures nothing, so it names what it does. */
export const IMPORT_INTO_PROGRESS_COPY: JobProgressCopy = {
  measuring: "vault.status.importing",
  copying: "vault.status.importing",
  finishing: "vault.status.importing",
};

/** What the person chose to import into a closed vault. */
export interface ImportIntoSource {
  /** Where it is, as core reads it. */
  path: string;
  /** Its name, which it lands under in the vault's top folder. */
  name: string;
  kind: "file" | "folder";
  /**
   * `path` does not end in `name`: a phone's picked folder, which core
   * reaches at `/upriv-saf-tree/<key>`, so its picker's name is sent with it.
   */
  namedByPicker?: boolean;
}

/** What the import window chose: the source and its Back up when it ends switch. */
export interface ImportIntoChoice {
  source: ImportIntoSource;
  backup: boolean;
}

/**
 * The import window opened again after core refused its password: what it
 * chose, and the refusal, marked on the password field until it is edited.
 */
export interface ImportIntoRetry {
  vaultId: string;
  choice: ImportIntoChoice;
  errorKey: I18nKey;
}

/**
 * Where the chosen item lands: under its own name made portable in the
 * vault's top folder, or, when that name is taken there, the first numbered
 * one, as core numbers a file (`photo_2.jpg`) or a folder (`Photos_2`). The
 * vault is closed, so which one it takes is known only once it lands.
 */
export function importIntoLanding(source: ImportIntoSource): { name: string; numbered: string } {
  const unique = source.kind === "folder" ? uniqueFolderName : uniqueName;
  const portable = portableName(source.name);
  const name = unique([], portable, "/");
  return { name, numbered: unique([name], portable, "/") };
}
