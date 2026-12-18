import { RpcError } from "../core-rpc/errors";
import { VAULT_ERROR_CODES } from "../vault/errors/codes";
import { isAbsoluteOsFilesystemPath, isContentUri } from "../folder-lists";
import { CREATE_VAULT_ARCHIVE_PASSWORD_CLEARED } from "./defaults";
import type { CreateVaultDraft, CreateVaultImportKind, CreateVaultImportShape } from "./types";

export type CreateVaultImportDraft = Pick<
  CreateVaultDraft,
  | "source"
  | "importKind"
  | "importShape"
  | "importExtract"
  | "importKeepWorkspace"
  | "importKeepSettings"
  | "importKeepFolderLists"
  | "importCarriesWorkspace"
  | "importCarriesSettings"
  | "importCarriesFolderLists"
  | "importKeepBackups"
  | "importBackupCount"
  | "importSettingsTooNew"
  | "importFileName"
  | "zipLayout"
  | "importZipRejected"
  | "importZipProbeFailed"
>;

export type ImportDecision = Partial<CreateVaultImportDraft> & {
  source: CreateVaultDraft["source"];
  importFileName?: string;
};

function archiveKind(fileName: string): "zip" | "seven_zip" | null {
  const name = fileName.trim().toLowerCase();
  if (name.endsWith(".zip")) return "zip";
  if (name.endsWith(".7z")) return "seven_zip";
  return null;
}

function shapeOf(draft: ImportDecision): CreateVaultImportShape {
  return draft.importShape ?? "file";
}

function extractWanted(draft: ImportDecision): boolean {
  return draft.importExtract !== false;
}

/** Extract is offered for an ordinary `.zip` or a `.7z`, not a folder or a store zip. */
export function importExtractApplies(draft: ImportDecision): boolean {
  if (draft.importZipProbeFailed) return false;
  if (draft.source !== "import" || draft.importKind === "backup") return false;
  if (shapeOf(draft) === "directory") return false;
  const kind = archiveKind(draft.importFileName ?? "");
  if (kind === "seven_zip") return true;
  if (kind !== "zip") return false;
  if (draft.zipLayout === "store") return false;
  return draft.zipLayout === "files" || draft.importZipRejected === true;
}

/** The user can see Extract and left it on. */
export function importExtractEnabled(draft: ImportDecision): boolean {
  return importExtractApplies(draft) && extractWanted(draft);
}

function isStoreZip(draft: ImportDecision): boolean {
  return (
    shapeOf(draft) !== "directory" &&
    archiveKind(draft.importFileName ?? "") === "zip" &&
    (draft.importKind === "backup" || draft.zipLayout === "store")
  );
}

/** True when the password step must probe a logical `.7z` (not zip / backup). */
export function createVaultImportNeedsArchivePassword(draft: ImportDecision): boolean {
  if (draft.source !== "import" || draft.importKind === "backup") return false;
  return importExtractEnabled(draft) && archiveKind(draft.importFileName ?? "") === "seven_zip";
}

/**
 * The switch that keeps the archive's file manager layout shows. A `.7z` cannot
 * be read before its password, so it shows there whether the file has one or not.
 */
export function importKeepWorkspaceApplies(draft: ImportDecision): boolean {
  if (!importExtractEnabled(draft)) return false;
  return (
    archiveKind(draft.importFileName ?? "") === "seven_zip" || draft.importCarriesWorkspace === true
  );
}

/**
 * The switch that keeps the archive's vault settings shows, like the layout's,
 * and also when the settings it carries are a newer Upriv's: then it stays
 * off and locked, with its line.
 */
export function importKeepSettingsApplies(draft: ImportDecision): boolean {
  if (!importExtractEnabled(draft)) return false;
  return (
    archiveKind(draft.importFileName ?? "") === "seven_zip" ||
    draft.importCarriesSettings === true ||
    draft.importSettingsTooNew === true
  );
}

/** Vault settings a file carries belong in this draft. A store copy always takes them. */
export function importUsesCarriedSettings(draft: ImportDecision): boolean {
  if (draft.importKind === "backup" || draft.zipLayout === "store") return true;
  return importExtractEnabled(draft) && draft.importKeepSettings !== false;
}

/**
 * The switch that keeps the folder lists a file's settings carry shows when
 * they carry some, and for a `.7z`, which cannot be read before its password,
 * as the settings switch does.
 */
export function importKeepFolderListsApplies(draft: ImportDecision): boolean {
  if (draft.importCarriesFolderLists === true) return true;
  return (
    importKeepSettingsApplies(draft) && archiveKind(draft.importFileName ?? "") === "seven_zip"
  );
}

/** The folder lists a file carries belong in this draft: only when the person keeps them. */
export function importUsesCarriedFolderLists(draft: ImportDecision): boolean {
  return draft.importKeepFolderLists === true && importUsesCarriedSettings(draft);
}

/** The switch that brings the backups a store `.zip` carries shows when it carries some. */
export function importKeepBackupsApplies(draft: ImportDecision): boolean {
  return (
    draft.source === "import" &&
    draft.importKind !== "backup" &&
    isStoreZip(draft) &&
    (draft.importBackupCount ?? 0) > 0
  );
}

/**
 * The fields a `.7z` may fill wait for its password test: until then the wizard
 * cannot read the file, so an edit could lose to a value nobody has seen. Other
 * imports read their settings when the file is picked.
 */
export function createVaultSettingsLocked(
  draft: ImportDecision & { archivePasswordValidated: boolean },
): boolean {
  return (
    createVaultImportNeedsArchivePassword(draft) &&
    draft.importKeepSettings !== false &&
    !draft.archivePasswordValidated
  );
}

/**
 * The import makes a new store, sealed with a password the wizard gives (for
 * an extracted `.7z`, the `.7z`'s or a new one, as `createVaultSetsPassword`
 * decides). A store copy or a backup keeps the password it has, and a `.zip`
 * gets none until the wizard knows what it holds.
 */
export function importSetsVaultPassword(draft: ImportDecision): boolean {
  if (draft.source !== "import" || draft.importKind === "backup") return false;
  if (isStoreZip(draft)) return false;
  if (
    shapeOf(draft) !== "directory" &&
    archiveKind(draft.importFileName ?? "") === "zip" &&
    !draft.zipLayout &&
    !draft.importZipRejected
  ) {
    return false;
  }
  return true;
}

/** An ordinary `.zip` is unpacked into a new vault (Extract on). */
export function importZipWrapsDocuments(draft: {
  source: CreateVaultDraft["source"];
  zipLayout: CreateVaultDraft["zipLayout"];
  importShape?: CreateVaultImportShape;
  importExtract?: boolean;
  importKind?: CreateVaultImportKind;
  importFileName?: string;
  importZipRejected?: boolean;
}): boolean {
  return (
    importExtractEnabled({
      source: draft.source,
      importKind: draft.importKind,
      importShape: draft.importShape,
      importExtract: draft.importExtract,
      importFileName: draft.importFileName ?? "",
      zipLayout: draft.zipLayout,
      importZipRejected: draft.importZipRejected,
    }) && draft.zipLayout === "files"
  );
}

export function createVaultImportPackageKind(
  draft: ImportDecision,
): "store_zip" | "seven_zip" | "files_zip" | "os_tree" {
  if (draft.importZipProbeFailed) {
    throw new RpcError(VAULT_ERROR_CODES.IMPORT_SOURCE_UNREADABLE, "import zip was not classified");
  }
  if (draft.importKind === "backup" || isStoreZip(draft)) return "store_zip";
  if (shapeOf(draft) === "directory") return "os_tree";
  const kind = archiveKind(draft.importFileName ?? "");
  if (kind === "zip" && draft.zipLayout === "files" && importExtractEnabled(draft)) {
    return "files_zip";
  }
  if (kind === "seven_zip" && importExtractEnabled(draft)) return "seven_zip";
  return "os_tree";
}

/**
 * Wire payload for vault import from a finished wizard. `archivePassword`
 * opens a `.7z` (`CreateVaultPasswords.archive`).
 */
export function createVaultImportPackage(
  result: ImportDecision & { importFilePath?: string },
  archivePassword: string | undefined,
):
  | {
      kind: "store_zip" | "seven_zip" | "files_zip" | "os_tree";
      archivePath?: string;
      archivePassword?: string;
      keepWorkspace?: boolean;
      keepBackups?: boolean;
    }
  | undefined {
  if (result.source !== "import") return undefined;
  const kind = createVaultImportPackageKind(result);
  const path = result.importFilePath?.trim() ?? "";
  const archivePath =
    result.importKind === "backup"
      ? path || undefined
      : isAbsoluteOsFilesystemPath(path) || isContentUri(path)
        ? path
        : undefined;
  return {
    kind,
    archivePath,
    archivePassword: kind === "seven_zip" ? archivePassword : undefined,
    keepWorkspace:
      kind === "seven_zip" || kind === "files_zip"
        ? result.importKeepWorkspace === true
        : undefined,
    keepBackups: importKeepBackupsApplies(result) ? result.importKeepBackups !== false : undefined,
  };
}

/** Fields written when the user picks a file or a folder in the Import option. */
export function createVaultImportSelectionPatch(
  picked: { path: string; fileName: string; shape: CreateVaultImportShape },
  previousPath: string,
): Partial<CreateVaultDraft> {
  return {
    source: "import",
    importShape: picked.shape,
    importExtract: true,
    importFileName: picked.fileName,
    importFilePath: picked.path,
    displayName: "",
    password: "",
    passwordConfirm: "",
    ...CREATE_VAULT_ARCHIVE_PASSWORD_CLEARED,
    importKind: "file",
    ...(picked.path !== previousPath
      ? {
          zipLayout: null,
          importZipRejected: false,
          importZipProbeFailed: false,
          importZipTooNew: false,
        }
      : {}),
  };
}
