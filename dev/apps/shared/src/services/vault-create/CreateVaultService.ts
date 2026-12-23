import type { ImportClassification } from "../../domain/vault-create/importClassification";
import type {
  CreateVaultImportKind,
  CreateVaultImportShape,
} from "../../domain/vault-create/types";

/** What the person chose to import, on its way to the look inside it. */
export interface ImportPackageFile {
  path: string;
  fileName: string;
  kind: CreateVaultImportKind;
  shape: CreateVaultImportShape;
}

/** Create-vault wizard platform hooks: the pickers, and the look into what was chosen. */
export interface CreateVaultService {
  /**
   * Whether `password` opens the `.7z` at `path`, and what the file holds. An
   * empty one opens a `.7z` that has none. `null` is a wrong password:
   * testing one is not an error path. Runs as the job `job`, with no time
   * limit: a stop rejects with `job_stopped`.
   */
  testImportPackagePassword(
    password: string,
    path: string,
    job: string,
  ): Promise<ImportClassification | null>;
  /**
   * Look into a chosen `.zip`, backup, or folder: a vault or ordinary files,
   * and the settings it carries. A folder is looked into as the job `job`,
   * with no time limit. Rejects when core cannot say (`import_archive_invalid`
   * for a `.zip` it cannot open).
   */
  readImportPackageSettings(
    importFile: ImportPackageFile,
    job: string,
  ): Promise<ImportClassification>;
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
