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

/**
 * What an import holds before core has looked into the chosen file or folder,
 * with the switches that answer what it finds. A new draft starts here, and so
 * does each new choice.
 */
export const CREATE_VAULT_IMPORT_UNREAD: Readonly<
  Pick<
    CreateVaultDraft,
    | "importLayout"
    | "importVaultName"
    | "importOtherItems"
    | "importNote"
    | "importRejected"
    | "importProbeFailed"
    | "importTooNew"
    | "importCarriesWorkspace"
    | "importCarriesSettings"
    | "importSettingsTooNew"
    | "importBackupCount"
    | "importVaultOnly"
    | "importKeepWorkspace"
    | "importKeepSettings"
    | "importKeepBackups"
  >
> = {
  importLayout: null,
  importVaultName: null,
  importOtherItems: 0,
  importNote: null,
  importRejected: false,
  importProbeFailed: false,
  importTooNew: false,
  importCarriesWorkspace: false,
  importCarriesSettings: false,
  importSettingsTooNew: false,
  importBackupCount: 0,
  importVaultOnly: true,
  importKeepWorkspace: true,
  importKeepSettings: true,
  importKeepBackups: true,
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
    importFileName: "",
    importFilePath: "",
    ...CREATE_VAULT_IMPORT_UNREAD,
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
