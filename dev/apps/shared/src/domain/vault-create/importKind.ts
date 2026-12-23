import { isAbsoluteOsFilesystemPath, isContentUri } from "../folder-lists";
import { CREATE_VAULT_ARCHIVE_PASSWORD_CLEARED } from "./defaults";
import type { ImportAnswers } from "./importBlocked";
import type { CreateVaultDraft, CreateVaultImportShape, CreateVaultSource } from "./types";

export type CreateVaultImportDraft = Pick<
  CreateVaultDraft,
  | "source"
  | "importKind"
  | "importShape"
  | "importExtract"
  | "importVaultOnly"
  | "importKeepWorkspace"
  | "importKeepSettings"
  | "importCarriesWorkspace"
  | "importCarriesSettings"
  | "importKeepBackups"
  | "importBackupCount"
  | "importSettingsTooNew"
  | "importFileName"
  | "importLayout"
  | "importOtherItems"
  | "importRejected"
  | "importProbeFailed"
  | "archivePassword"
  | "archivePasswordValidated"
>;

export type ImportDecision = Partial<CreateVaultImportDraft> & {
  source: CreateVaultDraft["source"];
};

/** What a finished import is, on its way to core. */
export type VaultImportPackageKind = "store" | "seven_zip" | "files_zip" | "os_tree";

/** A new vault made from what the person chose, with what they answered so far. */
export interface VaultImportPackage extends ImportAnswers {
  kind: VaultImportPackageKind;
  /** The chosen file or folder, or a backup's locator. */
  archivePath?: string;
  /** The name of a chosen vault folder, as its picker gave it: a phone's address ends in none. */
  name?: string;
  /** Opens a `.7z`; absent when it has no password. */
  archivePassword?: string;
  /** A `.7z` or a `.zip` of files: keep the file manager layout it carries. */
  keepWorkspace?: boolean;
  /** A vault copy: the backups beside it join the new vault's backups. */
  keepBackups?: boolean;
}

/** What was chosen, by its shape and the end of its name. */
function chosenKind(draft: ImportDecision): "zip" | "seven_zip" | "folder" | "file" {
  if (draft.importShape === "directory") return "folder";
  const name = (draft.importFileName ?? "").trim().toLowerCase();
  if (name.endsWith(".zip")) return "zip";
  if (name.endsWith(".7z")) return "seven_zip";
  return "file";
}

/**
 * Core looks into it as soon as it is chosen: a `.zip`, a backup, or a folder.
 * A `.7z` waits for its password test.
 */
export function importIsLookedInto(draft: ImportDecision): boolean {
  if (draft.source !== "import") return false;
  const kind = chosenKind(draft);
  return draft.importKind === "backup" || kind === "zip" || kind === "folder";
}

/** Core is still looking into it, so nobody knows yet what the import will be. A backup is a vault. */
export function importPending(draft: ImportDecision): boolean {
  return (
    importIsLookedInto(draft) &&
    draft.importKind !== "backup" &&
    !draft.importLayout &&
    !draft.importRejected &&
    !draft.importProbeFailed
  );
}

/** A vault, copied as it is: a backup, or the one a `.zip` or a folder holds. */
export function importsVaultCopy(draft: ImportDecision): boolean {
  if (draft.source !== "import") return false;
  if (draft.importKind === "backup") return true;
  return draft.importLayout === "store" && draft.importVaultOnly !== false;
}

/** Import only the vault is offered where something else is beside it. */
export function importVaultOnlyApplies(draft: ImportDecision): boolean {
  return (
    draft.source === "import" &&
    draft.importKind !== "backup" &&
    draft.importLayout === "store" &&
    (draft.importOtherItems ?? 0) > 0
  );
}

/** Extract is offered for a `.7z`, and for a `.zip` that goes in as files or that core cannot open. */
export function importExtractApplies(draft: ImportDecision): boolean {
  if (draft.source !== "import" || importsVaultCopy(draft) || draft.importProbeFailed) return false;
  const kind = chosenKind(draft);
  if (kind === "seven_zip") return true;
  return kind === "zip" && !importPending(draft);
}

/** The person can see Extract and left it on. */
export function importExtractEnabled(draft: ImportDecision): boolean {
  return importExtractApplies(draft) && draft.importExtract !== false;
}

/** A `.7z` is unpacked into the new vault. */
export function importUnpacksSevenZip(draft: ImportDecision): boolean {
  return chosenKind(draft) === "seven_zip" && importExtractEnabled(draft);
}

/** A `.zip` core can open is unpacked into the new vault. */
export function importUnpacksZip(draft: ImportDecision): boolean {
  return chosenKind(draft) === "zip" && importExtractEnabled(draft) && !draft.importRejected;
}

/** The `.7z` being unpacked opened with no password. */
export function importSevenZipHasNoPassword(draft: ImportDecision): boolean {
  return (
    importUnpacksSevenZip(draft) &&
    draft.archivePasswordValidated === true &&
    !draft.archivePassword
  );
}

/** The Password step asks for the `.7z`'s own password, and tests it. */
export function createVaultImportNeedsArchivePassword(draft: ImportDecision): boolean {
  return importUnpacksSevenZip(draft) && !importSevenZipHasNoPassword(draft);
}

/**
 * The switch that keeps the archive's file manager layout shows. A `.7z` cannot
 * be read before its password, so it shows there whether the file has one or not.
 */
export function importKeepWorkspaceApplies(draft: ImportDecision): boolean {
  if (!importExtractEnabled(draft)) return false;
  return chosenKind(draft) === "seven_zip" || draft.importCarriesWorkspace === true;
}

/**
 * The switch that keeps the archive's vault settings shows, like the layout's,
 * and also when the settings it carries are a newer Upriv's: then it stays
 * off and locked, with its line. The settings of a vault that goes in as files
 * are not the new vault's.
 */
export function importKeepSettingsApplies(draft: ImportDecision): boolean {
  if (!importExtractEnabled(draft) || draft.importLayout === "store") return false;
  return (
    chosenKind(draft) === "seven_zip" ||
    draft.importCarriesSettings === true ||
    draft.importSettingsTooNew === true
  );
}

/** Vault settings a file carries belong in this draft. A vault copy always takes them. */
export function importUsesCarriedSettings(draft: ImportDecision): boolean {
  if (importsVaultCopy(draft)) return true;
  if (draft.importLayout === "store") return false;
  return importExtractEnabled(draft) && draft.importKeepSettings !== false;
}

/** The switch that brings the backups beside a chosen vault shows when it has some. */
export function importKeepBackupsApplies(draft: ImportDecision): boolean {
  return (
    importsVaultCopy(draft) && draft.importKind !== "backup" && (draft.importBackupCount ?? 0) > 0
  );
}

/**
 * The fields a `.7z` may fill wait for its password test: until then the wizard
 * cannot read the file, so an edit could lose to a value nobody has seen. Other
 * imports read their settings when the file is picked.
 */
export function createVaultSettingsLocked(draft: ImportDecision): boolean {
  return (
    createVaultImportNeedsArchivePassword(draft) &&
    draft.importKeepSettings !== false &&
    !draft.archivePasswordValidated
  );
}

/**
 * The create makes a **new** `store/`, so the person chooses what it is sealed
 * with: its password (for an unpacked `.7z`, the `.7z`'s or a new one, as
 * `createVaultSetsPassword` decides), the unlock effort, and the storage value.
 * A vault copy keeps all three as they are, and they show locked. So they do
 * until core has looked into what was chosen: a default is never shown as
 * chosen, and no password is asked for that may not be needed.
 */
export function createVaultMakesNewStore(draft: ImportDecision): boolean {
  if (draft.source !== "import") return true;
  return !importsVaultCopy(draft) && !importPending(draft) && !draft.importProbeFailed;
}

function createVaultImportPackageKind(draft: ImportDecision): VaultImportPackageKind {
  if (importsVaultCopy(draft)) return "store";
  if (importUnpacksSevenZip(draft)) return "seven_zip";
  if (importUnpacksZip(draft)) return "files_zip";
  return "os_tree";
}

/**
 * A chosen folder goes in as ordinary files: core looked into it and found no
 * vault to copy, or the person wants everything it holds.
 */
export function importCopiesFolder(draft: ImportDecision): boolean {
  return (
    draft.source === "import" &&
    chosenKind(draft) === "folder" &&
    Boolean(draft.importLayout) &&
    !importsVaultCopy(draft)
  );
}

/**
 * Wire payload for the import of a finished wizard. `archivePassword` opens a
 * `.7z` (`CreateVaultPasswords.archive`).
 */
export function createVaultImportPackage(
  result: ImportDecision & { importFilePath?: string },
  archivePassword: string | undefined,
): VaultImportPackage | undefined {
  if (result.source !== "import") return undefined;
  const kind = createVaultImportPackageKind(result);
  const path = result.importFilePath?.trim() ?? "";
  const reachable =
    result.importKind === "backup"
      ? path !== ""
      : isAbsoluteOsFilesystemPath(path) || isContentUri(path);
  return {
    kind,
    archivePath: reachable ? path : undefined,
    name:
      kind === "store" && result.importShape === "directory" ? result.importFileName : undefined,
    archivePassword: kind === "seven_zip" ? archivePassword : undefined,
    keepWorkspace:
      kind === "seven_zip" || kind === "files_zip"
        ? result.importKeepWorkspace === true
        : undefined,
    keepBackups: importKeepBackupsApplies(result) ? result.importKeepBackups !== false : undefined,
  };
}

/**
 * The fields a choice of source starts with: no file, no name, no password.
 * What core said about the last choice goes with it (`forgetChosenFile`).
 */
export function createVaultSourcePatch(source: CreateVaultSource): Partial<CreateVaultDraft> {
  return {
    source,
    importKind: "file",
    importShape: "file",
    importExtract: true,
    importFileName: "",
    importFilePath: "",
    displayName: "",
    password: "",
    passwordConfirm: "",
    ...CREATE_VAULT_ARCHIVE_PASSWORD_CLEARED,
  };
}

/** Fields written when the person picks a file or a folder in the Import option. */
export function createVaultImportSelectionPatch(picked: {
  path: string;
  fileName: string;
  shape: CreateVaultImportShape;
}): Partial<CreateVaultDraft> {
  return {
    ...createVaultSourcePatch("import"),
    importShape: picked.shape,
    importFileName: picked.fileName,
    importFilePath: picked.path,
  };
}
