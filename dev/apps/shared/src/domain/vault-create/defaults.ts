import { DEFAULT_DELETE_MODE } from "../delete-mode";
import {
  DEFAULT_CLIPBOARD_CLEAR_MINUTES,
  DEFAULT_KDF_COST,
  DEFAULT_SEVEN_ZIP,
  kdfChoiceFromCost,
} from "../vault-settings";
import type { CreateVaultDraft } from "./types";

/**
 * A `.7z`'s password, its test, and the vault password choice, as a new draft
 * holds them. They belong to the chosen file: a new source, file, or Extract
 * clears them.
 */
export const CREATE_VAULT_ARCHIVE_PASSWORD_CLEARED: Readonly<
  Pick<
    CreateVaultDraft,
    | "archivePassword"
    | "archivePasswordValidated"
    | "archivePasswordTestFailed"
    | "archivePasswordTestError"
    | "vaultPasswordChoice"
  >
> = {
  archivePassword: "",
  archivePasswordValidated: false,
  archivePasswordTestFailed: false,
  archivePasswordTestError: null,
  vaultPasswordChoice: "archive",
};

export function createVaultDraftEqual(a: CreateVaultDraft, b: CreateVaultDraft): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function defaultOrderAtEnd(existingOrders: readonly number[]): number {
  if (existingOrders.length === 0) return 1;
  return Math.max(...existingOrders) + 1;
}

export function createEmptyCreateVaultDraft(existingOrders: readonly number[]): CreateVaultDraft {
  return {
    source: null,
    importKind: "file",
    importShape: "file",
    importExtract: true,
    importKeepWorkspace: true,
    importKeepSettings: true,
    importKeepFolderLists: false,
    importCarriesWorkspace: false,
    importCarriesSettings: false,
    importCarriesFolderLists: false,
    importKeepBackups: true,
    importBackupCount: 0,
    importSettingsTooNew: false,
    importFileName: "",
    importFilePath: "",
    zipLayout: null,
    importZipRejected: false,
    importZipProbeFailed: false,
    importZipTooNew: false,
    displayName: "",
    password: "",
    passwordConfirm: "",
    ...CREATE_VAULT_ARCHIVE_PASSWORD_CLEARED,
    auto_close: {
      enabled: false,
      idle_minutes: 15,
      when_busy: "wait",
    },
    clipboard: {
      enabled: true,
      clear_minutes: DEFAULT_CLIPBOARD_CLEAR_MINUTES,
    },
    backup: {
      enabled: true,
      retention: "keep_last",
      keep_last: 1,
      skip_unchanged: true,
      keep_current: true,
      devices: {},
    },
    kdf: kdfChoiceFromCost(DEFAULT_KDF_COST),
    archiveKdf: null,
    storage: { mode: "encrypted", plain_files: "chosen" },
    unlocked_folder: { when_encrypted: "inherit", confirm_changes: true, devices: {} },
    security: {
      overwrite: DEFAULT_DELETE_MODE,
      hide_sizes: true,
    },
    seven_zip: { ...DEFAULT_SEVEN_ZIP },
    file_manager: { confirm_delete: true, confirm_suspicious_links: true },
    order: defaultOrderAtEnd(existingOrders),
    hidden: false,
    groupMode: "none",
    groupId: "",
    groupName: "",
  };
}
