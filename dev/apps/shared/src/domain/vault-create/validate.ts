import { validateDisplayName } from "../vault/displayName";
import {
  validateVaultName,
  type TakenVaultName,
  type VaultNameValidationCode,
} from "../vault/vaultName";
import {
  VAULT_BACKUP_LIST,
  VAULT_UNLOCKED_LIST,
  encryptedFolderUnchosen,
  fixedBackupFolders,
  isAbsoluteOsFilesystemPath,
  isContentUri,
  rowProblems,
  type AppUnlockedFolders,
  type DeviceGroups,
  type FolderListPolicy,
  type HereDevice,
} from "../folder-lists";
import { storageModeIsPlaintext } from "../vault/types";
import { CREATE_VAULT_STEPS } from "./types";
import type { CreateVaultDraft, CreateVaultStepId, CreateVaultStepStatus } from "./types";
import {
  createVaultImportNeedsArchivePassword,
  createVaultSettingsLocked,
  importPending,
} from "./importKind";
import { createVaultSetsPassword } from "./password";

export type CreateVaultValidationCode =
  | VaultNameValidationCode
  | "source_missing"
  | "import_file_missing"
  /** Core is still looking into what was chosen. */
  | "import_pending"
  /** Core cannot open the chosen `.zip`, which Extract asks it to unpack. */
  | "import_rejected"
  /** Core could not look into what was chosen. */
  | "import_unreadable"
  /** A newer Upriv wrote the vault that was chosen. */
  | "import_file_too_new"
  | "password_empty"
  | "password_mismatch"
  /**
   * The `.7z`'s own password: missing, not tested yet, refused by its test,
   * or tested by a test that could not tell (`archivePasswordTestError` says why).
   */
  | "archive_password_empty"
  | "archive_password_untested"
  | "archive_password_wrong"
  | "archive_password_test_error"
  | "group_missing"
  | "group_name_empty"
  | "group_name_too_long"
  | "group_name_invalid"
  /** A folder a row of the unlocked folder list holds, on any device, cannot be used. */
  | "unlocked_folder_row_invalid"
  /** The draft turns this vault's unlocked folder on, and this device has no folder chosen for it. */
  | "unlocked_folder_unchosen"
  /** A folder a row of the backup list holds, on any device, cannot be used. */
  | "backup_folder_row_invalid";

/** The folder lists a new vault joins, as this device sees them. */
export interface CreateVaultLists {
  /** This device; `null` while unknown. */
  here: HereDevice | null;
  /** The app's unlocked folders: what As App settings gives the new vault on this device. */
  appUnlocked: AppUnlockedFolders;
  /**
   * The data folder in use, which no backup row here may repeat. `null` while
   * it is not known, and on a phone, which reaches it as a mount and not by
   * the address a row holds.
   */
  dataFolder: string | null;
}

/** No device known yet: no folder is missing. */
export const NO_CREATE_VAULT_LISTS: CreateVaultLists = {
  here: null,
  appUnlocked: { when_encrypted: false, devices: {} },
  dataFolder: null,
};

/**
 * True when a row of any device's group has a path the rules refuse. Core
 * writes a new vault's lists as they are, so every row is checked here, the
 * ones a carried settings file brought too. A row of `here` may not repeat
 * its `fixedHere` folders.
 */
function rowsInvalid<F extends string>(
  groups: DeviceGroups<F>,
  policy: FolderListPolicy<F>,
  here: HereDevice | null,
  fixedHere: readonly string[] = [],
): boolean {
  return Object.entries(groups).some(([id, group]) => {
    const fixed = id === here?.id ? fixedHere : [];
    return rowProblems(undefined, group, policy, fixed).size > 0;
  });
}

/**
 * The draft gives the new vault an unlocked folder this device has no folder
 * for. A vault that follows the app is not one: the app's own switch and list
 * leave every such vault the same.
 */
function unlockedFolderUnchosen(draft: CreateVaultDraft, lists: CreateVaultLists): boolean {
  if (storageModeIsPlaintext(draft.storage.mode)) return false;
  return (
    encryptedFolderUnchosen(lists.appUnlocked, draft.unlocked_folder, lists.here) &&
    !encryptedFolderUnchosen(lists.appUnlocked, null, lists.here)
  );
}

/** Mock lifecycle unlock (`trim().length >= 4`). Live create and open refuse only an empty one. */
const MOCK_LIFECYCLE_PASSWORD_MIN_LENGTH = 4;

/** Mock unlock and password or Unlock effort changes reject this word. Live create does not. */
const MOCK_LIFECYCLE_WRONG_PASSWORD = "wrong";

/** Prototype mock unlock — still trims. Not used on live create. */
export function isMockLifecyclePasswordValid(password: string): boolean {
  const trimmed = password.trim();
  if (!trimmed) return false;
  if (trimmed.length < MOCK_LIFECYCLE_PASSWORD_MIN_LENGTH) return false;
  return trimmed !== MOCK_LIFECYCLE_WRONG_PASSWORD;
}

/**
 * Something was typed. Spaces are a password like any other: Argon2 receives
 * the password bytes exactly as typed, and only an empty field is refused.
 */
export function isLifecyclePasswordPresent(password: string): boolean {
  return password.length > 0;
}

function importSourcePathAccepted(draft: CreateVaultDraft): boolean {
  if (draft.importKind === "backup") return draft.importFilePath !== "";
  if (!draft.importFileName.trim()) return false;
  if (draft.importShape === "directory") {
    return isAbsoluteOsFilesystemPath(draft.importFilePath) || isContentUri(draft.importFilePath);
  }
  return isAbsoluteOsFilesystemPath(draft.importFilePath);
}

/** What keeps the chosen file or folder from being imported; `null` when nothing does. */
function importProblem(draft: CreateVaultDraft): CreateVaultValidationCode | null {
  if (!importSourcePathAccepted(draft)) return "import_file_missing";
  if (draft.importTooNew) return "import_file_too_new";
  if (draft.importProbeFailed) return "import_unreadable";
  if (draft.importRejected && draft.importExtract) return "import_rejected";
  return importPending(draft) ? "import_pending" : null;
}

export function validateCreateVaultStep(
  stepId: CreateVaultStepId,
  draft: CreateVaultDraft,
  takenNames: readonly TakenVaultName[],
  /** When set, `existing` group assignment must reference a live group id. */
  knownGroupIds: readonly string[] = [],
  lists: CreateVaultLists = NO_CREATE_VAULT_LISTS,
): CreateVaultValidationCode[] {
  switch (stepId) {
    case "source": {
      if (!draft.source) return ["source_missing"];
      const problem = draft.source === "import" ? importProblem(draft) : null;
      return problem ? [problem] : [];
    }
    case "name": {
      // The name may still come from the file, and this step's fields are locked.
      if (createVaultSettingsLocked(draft)) return [];
      const nameError = validateVaultName(draft.displayName, takenNames);
      return nameError ? [nameError] : [];
    }
    case "password": {
      const errors: CreateVaultValidationCode[] = [];
      if (createVaultImportNeedsArchivePassword(draft)) {
        if (!isLifecyclePasswordPresent(draft.archivePassword))
          errors.push("archive_password_empty");
        if (draft.archivePasswordTestError) {
          errors.push("archive_password_test_error");
        } else if (!draft.archivePasswordValidated) {
          errors.push(
            draft.archivePasswordTestFailed
              ? "archive_password_wrong"
              : "archive_password_untested",
          );
        }
      }
      if (createVaultSetsPassword(draft)) {
        if (!isLifecyclePasswordPresent(draft.password)) errors.push("password_empty");
        if (draft.password !== draft.passwordConfirm) errors.push("password_mismatch");
      }
      return errors;
    }
    case "settings": {
      const errors: CreateVaultValidationCode[] = [];
      if (draft.groupMode === "existing") {
        const groupId = draft.groupId.trim();
        if (!groupId || !knownGroupIds.includes(groupId)) {
          errors.push("group_missing");
        }
      }
      if (draft.groupMode === "create") {
        const nameError = validateDisplayName(draft.groupName);
        if (nameError === "empty") errors.push("group_name_empty");
        else if (nameError === "too_long") errors.push("group_name_too_long");
        else if (nameError) errors.push("group_name_invalid");
      }
      const { here, dataFolder } = lists;
      const fixedBackups = here ? fixedBackupFolders(here.system, dataFolder) : [];
      if (rowsInvalid(draft.backup.devices, VAULT_BACKUP_LIST, here, fixedBackups)) {
        errors.push("backup_folder_row_invalid");
      }
      if (rowsInvalid(draft.unlocked_folder.devices, VAULT_UNLOCKED_LIST, here)) {
        errors.push("unlocked_folder_row_invalid");
      }
      if (unlockedFolderUnchosen(draft, lists)) errors.push("unlocked_folder_unchosen");
      return errors;
    }
    default:
      return [];
  }
}

export function validateAllCreateVaultSteps(
  draft: CreateVaultDraft,
  takenNames: readonly TakenVaultName[],
  knownGroupIds: readonly string[] = [],
  lists: CreateVaultLists = NO_CREATE_VAULT_LISTS,
): Partial<Record<CreateVaultStepId, CreateVaultValidationCode[]>> {
  const result: Partial<Record<CreateVaultStepId, CreateVaultValidationCode[]>> = {};
  for (const stepId of CREATE_VAULT_STEPS) {
    const errors = validateCreateVaultStep(stepId, draft, takenNames, knownGroupIds, lists);
    if (errors.length > 0) result[stepId] = errors;
  }
  return result;
}

export function getCreateVaultStepStatus(
  stepId: CreateVaultStepId,
  draft: CreateVaultDraft,
  takenNames: readonly TakenVaultName[],
  attemptedSteps: ReadonlySet<CreateVaultStepId>,
  submitAttempted: boolean,
  knownGroupIds: readonly string[] = [],
  lists: CreateVaultLists = NO_CREATE_VAULT_LISTS,
): CreateVaultStepStatus {
  const errors = validateCreateVaultStep(stepId, draft, takenNames, knownGroupIds, lists);
  if (errors.length === 0) {
    const locks = stepId === "name" || stepId === "settings";
    return locks && createVaultSettingsLocked(draft) ? "waiting" : "ready";
  }
  if (submitAttempted || attemptedSteps.has(stepId)) return "error";
  return "incomplete";
}

export function canSubmitCreateVault(
  draft: CreateVaultDraft,
  takenNames: readonly TakenVaultName[],
  knownGroupIds: readonly string[] = [],
  lists: CreateVaultLists = NO_CREATE_VAULT_LISTS,
): boolean {
  return (
    Object.keys(validateAllCreateVaultSteps(draft, takenNames, knownGroupIds, lists)).length === 0
  );
}

/** The steps a vault cannot be made without; every setting starts on a default. */
const ESSENTIAL_STEPS = ["source", "name", "password"] as const satisfies CreateVaultStepId[];

/** Source, Name, and Password miss nothing: Create can be pressed from any step. */
export function createVaultEssentialsReady(
  draft: CreateVaultDraft,
  takenNames: readonly TakenVaultName[],
): boolean {
  return ESSENTIAL_STEPS.every(
    (stepId) => validateCreateVaultStep(stepId, draft, takenNames).length === 0,
  );
}
