import type { ErrorMessage } from "../vault/errors/insufficientRam";
import type { KdfCost } from "../vault-settings/kdf";
import type { KdfChoice } from "../vault-settings/kdfInput";
import type { VaultSettingsConfig } from "../vault-settings";

export type CreateVaultSource = "import" | "scratch";

/** What a chosen `.zip` or folder holds: a vault (`store`), or ordinary files. */
export type ImportLayout = "store" | "files";

/**
 * What else is in a choice that goes in as ordinary files: vaults Upriv does
 * not bring in from there.
 */
export type ImportNote = "several_vaults" | "data_folder" | "vault_in_7z";

/** How an import draft was chosen — a backup tree is not a `.7z` archive. */
export type CreateVaultImportKind = "file" | "backup";

/** What the Import option picked. A directory's children land in the vault's top folder. */
export type CreateVaultImportShape = "file" | "directory";

export const CREATE_VAULT_STEPS = [
  "source",
  "identity",
  "password",
  "general",
  "advanced",
] as const;

export type CreateVaultStepId = (typeof CREATE_VAULT_STEPS)[number];

/** `waiting`: this step's fields are locked until the `.7z` password test passes. */
export type CreateVaultStepStatus = "ready" | "incomplete" | "error" | "waiting";

/**
 * What a vault made from a `.7z` opens with: `archive`, the password that
 * opens the `.7z`; `own`, a password of its own, typed with its confirmation.
 */
export type CreateVaultPasswordChoice = "archive" | "own";

/**
 * The passwords a finished wizard hands over, never kept with its result: the
 * new vault's, and the one that opens a `.7z` (absent for any other source).
 */
export interface CreateVaultPasswords {
  vault: string;
  archive?: string;
}

/** How the new vault joins a group — applied only on Create (not while drafting). */
export type CreateVaultGroupMode = "none" | "existing" | "create";

export type CreateVaultGroupAssignment =
  | { kind: "none" }
  | { kind: "existing"; groupId: string }
  | { kind: "create"; displayName: string };

export interface CreateVaultDraft {
  source: CreateVaultSource | null;
  /** `backup` skips 7z password/probe and copies frozen `store/`. */
  importKind: CreateVaultImportKind;
  /** `directory` copies the folder's children. `file` is one file or an archive. */
  importShape: CreateVaultImportShape;
  /**
   * Unpack an ordinary `.zip` or `.7z`. Ignored for a folder, a normal file,
   * and a vault copied as it is. Defaults on.
   */
  importExtract: boolean;
  /**
   * Bring in only the vault the chosen `.zip` or folder holds. Off, everything
   * in it goes in as ordinary files. Defaults on.
   */
  importVaultOnly: boolean;
  /** Keep the file manager layout the archive carries. Defaults on. */
  importKeepWorkspace: boolean;
  /** Use the vault settings the archive carries. Defaults on. */
  importKeepSettings: boolean;
  /** The chosen `.zip` of files carries a file manager layout. */
  importCarriesWorkspace: boolean;
  /**
   * What was chosen carries vault settings. A `.zip` and a folder say so when
   * they are looked into, a `.7z` when its password test passes.
   */
  importCarriesSettings: boolean;
  /**
   * Bring the backups beside the chosen vault into the new vault's backups.
   * Defaults on: they are there because the person chose to export them.
   */
  importKeepBackups: boolean;
  /** How many backups are beside the chosen vault. */
  importBackupCount: number;
  /**
   * The vault settings the chosen file carries are a newer Upriv's: they are
   * not used, and Use this file's vault settings stays off.
   */
  importSettingsTooNew: boolean;
  importFileName: string;
  importFilePath: string;
  /**
   * What core found in the chosen `.zip`, backup, or folder. `null` for
   * anything else, and until core has looked into it.
   */
  importLayout: ImportLayout | null;
  /** The name of the vault core found in it; `null` when it holds none, or none with a name. */
  importVaultName: string | null;
  /** The files and folders beside that vault, which Import only the vault leaves out. */
  importOtherItems: number;
  /** What the person should know before what they chose goes in as ordinary files. */
  importNote: ImportNote | null;
  /** Core cannot open the chosen `.zip`. It can still go in as one file. */
  importRejected: boolean;
  /**
   * Core could not look into what was chosen, so the import stays blocked.
   * This says nothing about the file, so Extract stays hidden.
   */
  importProbeFailed: boolean;
  /** The look failed because a newer Upriv wrote the vault that was chosen. */
  importTooNew: boolean;
  displayName: string;
  /** The new vault's own password, with its confirmation. */
  password: string;
  passwordConfirm: string;
  /** The password that opens the chosen `.7z`, tested before the steps after it. */
  archivePassword: string;
  /** The `.7z` opened with `archivePassword`. With an empty one, it has no password. */
  archivePasswordValidated: boolean;
  /** The last test refused the password. */
  archivePasswordTestFailed: boolean;
  /**
   * Why the last test could not tell whether the password opens the `.7z`
   * (room, RAM, a file it refuses or cannot read), as the field says it.
   * `null` when it told, or has not run.
   */
  archivePasswordTestError: ErrorMessage | null;
  /** What a vault made from a `.7z` opens with. */
  vaultPasswordChoice: CreateVaultPasswordChoice;
  auto_close: VaultSettingsConfig["auto_close"];
  clipboard: VaultSettingsConfig["clipboard"];
  /** The backup choices, with every device's group a file's settings carried. */
  backup: VaultSettingsConfig["backup"];
  /** The unlock effort the new store is sealed with — written to `vault.header`, not `config.toml`. */
  kdf: KdfChoice;
  /**
   * The effort the vault being copied already holds in its `vault.header`,
   * shown on the disabled fields. `null` means it did not say, so no option is
   * chosen.
   */
  archiveKdf: KdfCost | null;
  storage: VaultSettingsConfig["storage"];
  /** The unlocked folder switch and every device's group a file's settings carried. */
  unlocked_folder: VaultSettingsConfig["unlocked_folder"];
  security: Omit<VaultSettingsConfig["security"], "password_changed_at">;
  /** Carried from an import so create does not reset compression the form does not show. */
  seven_zip: VaultSettingsConfig["seven_zip"];
  /** Carried from an import like `seven_zip`; the form does not show it. */
  file_manager: VaultSettingsConfig["file_manager"];
  order: number;
  hidden: boolean;
  /** Deferred group membership — applied when the vault is created. */
  groupMode: CreateVaultGroupMode;
  /** Target when `groupMode === "existing"`. */
  groupId: string;
  /** New group name when `groupMode === "create"`. */
  groupName: string;
}

export interface CreateVaultResult {
  vaultId: string;
  displayName: string;
  order: number;
  storageMode: VaultSettingsConfig["storage"]["mode"];
  settings: VaultSettingsConfig;
  /** Set when the create seals a new store — persisted to `vault.header` only. */
  kdf?: KdfCost;
  groupAssignment: CreateVaultGroupAssignment;
  source: CreateVaultSource;
  importKind: CreateVaultImportKind;
  importShape: CreateVaultImportShape;
  importExtract: boolean;
  importVaultOnly: boolean;
  importKeepWorkspace: boolean;
  importKeepBackups: boolean;
  importBackupCount: number;
  importLayout: ImportLayout | null;
  importRejected: boolean;
  importFilePath?: string;
  importFileName?: string;
}
