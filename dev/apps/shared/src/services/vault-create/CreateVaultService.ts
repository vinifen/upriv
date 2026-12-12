import type { EmbeddedVaultSettings } from "../../domain/vault-create/applyEmbeddedVaultSettings";
import type { ImportZipClassification } from "../../domain/vault-create/zipClassification";

export interface ImportPackageProbe {
  ok: boolean;
  embedded: EmbeddedVaultSettings | null;
  /**
   * The name the new vault takes: the name the `.7z`'s settings hold, as the
   * person typed it, or else its package's vault folder, the id of the vault
   * it came from.
   */
  vaultName: string | null;
  /** The settings the `.7z` carries are a newer Upriv's, so `embedded` is `null`. */
  settingsTooNew: boolean;
}

/** A probe that read nothing from the file: a zip, whose settings come with its own read. */
export const NO_IMPORT_PACKAGE_PROBE: Omit<ImportPackageProbe, "ok"> = {
  embedded: null,
  vaultName: null,
  settingsTooNew: false,
};

/** Create-vault wizard platform hooks (import package probe). */
export interface CreateVaultService {
  /**
   * `ok: false` is a wrong password — probing is not an error path. A `.7z`
   * test runs as the job `job`: a stop rejects with `job_stopped`.
   */
  testImportPackagePassword(
    password: string,
    importFile: { path: string; fileName: string; kind?: "file" | "backup" } | undefined,
    job: string,
  ): Promise<ImportPackageProbe>;
  /**
   * Classify a `.zip` (store copy vs documents) and read store settings.
   * `null` means the archive could not be classified.
   */
  readImportPackageSettings(importFile: {
    path: string;
    fileName: string;
    kind?: "file" | "backup";
  }): Promise<ImportZipClassification | null>;
  /**
   * File picker, titled `title` where the system shows a title (desktop).
   * Resolves `null` when the user cancels.
   */
  selectImportPackageForProbe(title?: string): Promise<{ path: string; fileName: string } | null>;
  /**
   * Folder picker, titled `title` where the system shows a title. Absent on
   * platforms that have no directory dialog.
   */
  selectImportFolder?(title?: string): Promise<{ path: string; fileName: string } | null>;
}
