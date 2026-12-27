import { parseDeleteMode, type DeleteMode } from "../delete-mode";
import type { StorageMode } from "../vault/types";
import type { KdfCost } from "./kdf";
import { normalizeStoredName } from "../format/storedName";
import {
  ENCRYPTED_FOLDER_SWITCHES,
  VAULT_BACKUP_LIST,
  VAULT_UNLOCKED_LIST,
  parseDeviceGroups,
  type DeviceGroups,
  type EncryptedFolderSwitch,
  type VaultBackupChoice,
  type VaultUnlockedFolder,
} from "../folder-lists";

/**
 * Preference sections of vault settings, Backup before Auto-close and Clipboard
 * as the create window lists them, and Overwriting last. Lock is always close.
 * The storage value has its own screen (Storage), which takes the password.
 */
export const VAULT_SETTINGS_SECTIONS = [
  "vault",
  "unlocked_folder",
  "backup",
  "auto_close",
  "clipboard",
  "overwriting",
] as const;

export const CLIPBOARD_CLEAR_MINUTES_MIN = 1;
export const CLIPBOARD_CLEAR_MINUTES_MAX = 1440;
export const DEFAULT_CLIPBOARD_CLEAR_MINUTES = 2;

export type VaultSettingsSectionId = (typeof VAULT_SETTINGS_SECTIONS)[number];
/** `[backup] retention`: whether a close removes older backups. */
export type BackupRetention = "keep_last" | "keep_all";
/** `[seven_zip] compression`: how much an export `.7z` is compressed. */
export type CompressionPreset = "none" | "low" | "medium" | "high";

export const COMPRESSION_PRESETS = [
  "none",
  "low",
  "medium",
  "high",
] as const satisfies readonly CompressionPreset[];

const COMPRESSIONS = new Set<unknown>(COMPRESSION_PRESETS);

/** A compression that is absent or unknown reads as `none`. */
export function parseCompressionPreset(raw: unknown): CompressionPreset {
  return COMPRESSIONS.has(raw) ? (raw as CompressionPreset) : "none";
}

const ENCRYPTED_SWITCHES = new Set<EncryptedFolderSwitch>(ENCRYPTED_FOLDER_SWITCHES);

function clampClipboardMinutes(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return DEFAULT_CLIPBOARD_CLEAR_MINUTES;
  }
  return Math.max(
    CLIPBOARD_CLEAR_MINUTES_MIN,
    Math.min(CLIPBOARD_CLEAR_MINUTES_MAX, Math.round(raw)),
  );
}

export function normalizeVaultClipboardSection(raw: unknown): VaultSettingsConfig["clipboard"] {
  const src =
    typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : undefined;
  return {
    enabled: src?.enabled !== false,
    clear_minutes: clampClipboardMinutes(src?.clear_minutes),
  };
}

/**
 * Normalize display name, the lists, clipboard, the `.7z` compression, and the
 * overwriting settings: a mode that is absent or unknown reads as `keys`, Hide
 * file sizes is on unless off, and clipboard timed clearing defaults to on
 * after 2 min.
 */
export function normalizeVaultSettingsConfig(config: VaultSettingsConfig): VaultSettingsConfig {
  const encrypted = config.unlocked_folder?.when_encrypted;
  return {
    ...config,
    vault: {
      ...config.vault,
      display_name: normalizeStoredName(config.vault.display_name),
    },
    security: {
      ...config.security,
      overwrite: parseDeleteMode(config.security?.overwrite),
      hide_sizes: config.security?.hide_sizes !== false,
    },
    unlocked_folder: {
      when_encrypted: encrypted && ENCRYPTED_SWITCHES.has(encrypted) ? encrypted : "inherit",
      confirm_changes: config.unlocked_folder?.confirm_changes !== false,
      devices: parseDeviceGroups(config.unlocked_folder?.devices, VAULT_UNLOCKED_LIST),
    },
    backup: {
      ...config.backup,
      devices: parseDeviceGroups(config.backup?.devices, VAULT_BACKUP_LIST),
    },
    clipboard: normalizeVaultClipboardSection(config.clipboard),
    seven_zip: {
      ...config.seven_zip,
      compression: parseCompressionPreset(config.seven_zip?.compression),
    },
  };
}

/** What a plain-text vault puts in its folder while open. The file manager holds everything. */
export type PlainFiles = "chosen" | "whole";

/**
 * A vault's storage value (core `VaultStorage`). The vault's sealed index
 * holds it and decides; `config.toml` holds this copy for what runs before
 * the password. Only the Storage screen changes it, with the password.
 */
export interface VaultStorage {
  mode: StorageMode;
  plain_files: PlainFiles;
}

/**
 * `[auto_close] when_busy`: `wait` closes once nothing keeps the vault open (a
 * file manager import, a send to a plain-text folder); `close` stops that
 * work and closes on time.
 */
export type AutoCloseWhenBusy = "wait" | "close";

export const AUTO_CLOSE_WHEN_BUSY = [
  "wait",
  "close",
] as const satisfies readonly AutoCloseWhenBusy[];

export interface VaultSectionConfig {
  id: string;
  display_name: string;
  order: number;
  hidden: boolean;
}

export interface VaultSettingsConfig {
  vault: VaultSectionConfig;
  storage: VaultStorage;
  /** `[unlocked_folder]`: the encrypted switch, and the vault's list per device. */
  unlocked_folder: VaultUnlockedFolder;
  backup: {
    enabled: boolean;
    retention: BackupRetention;
    keep_last: number;
    /**
     * Close skips a zip when vault files match this device's last backup or
     * the newest one in the folder in use.
     */
    skip_unchanged: boolean;
    /**
     * With `skip_unchanged`: files that did not change still get a zip while
     * no backup in the folder in use, a close's or a save, holds the vault as
     * it is (the store was rewritten since, or the zips that hold it are in
     * another folder or gone).
     */
    keep_current: boolean;
    /** The vault's backup folder list, per device. */
    devices: DeviceGroups<VaultBackupChoice>;
  };
  security: {
    /**
     * Overwriting: how what the open vault lets go of leaves the disk (a
     * deleted or replaced file, the old parts of an edited one, Unclaimed data
     * deleted for good, the old backups a close replaces), read each time one
     * goes.
     */
    overwrite: DeleteMode;
    /** Hide file sizes: every stored file's size rounded. Applies from the next open. */
    hide_sizes: boolean;
    /** ISO 8601 UTC; set by app on change-password — not shown in settings UI. */
    password_changed_at?: string;
  };
  auto_close: {
    enabled: boolean;
    /** Minutes without activity inside Upriv before this vault closes. */
    idle_minutes: number;
    /** What happens when the time is up while work keeps the vault open. */
    when_busy: AutoCloseWhenBusy;
  };
  clipboard: {
    /** Clear copies made in this vault's file manager after `clear_minutes`. Default true. */
    enabled: boolean;
    /** Minutes before a copy made in this vault's file manager is cleared. */
    clear_minutes: number;
  };
  file_manager: {
    /** Ask before deleting a file or folder. "Don't ask again" turns it off. */
    confirm_delete: boolean;
    confirm_suspicious_links: boolean;
  };
  seven_zip: {
    encrypt_file_names: boolean;
    compression: CompressionPreset;
  };
  /**
   * `[importing]`: an import fills the vault and has not finished. Only core
   * writes and drops it; a settings save keeps what the file holds.
   */
  importing?: { started_at: string };
}

/** Export-time 7z defaults (create persists these so export can hydrate). */
export const DEFAULT_SEVEN_ZIP: VaultSettingsConfig["seven_zip"] = {
  encrypt_file_names: true,
  compression: "none",
};

export function vaultSettingsEqual(a: VaultSettingsConfig, b: VaultSettingsConfig): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** True when only `[vault].id` / `display_name` differ (rename path already persisted those). */
export function vaultSettingsEqualIgnoringIdentity(
  a: VaultSettingsConfig,
  b: VaultSettingsConfig,
): boolean {
  return vaultSettingsEqual(
    { ...a, vault: { ...a.vault, id: "", display_name: "" } },
    { ...b, vault: { ...b.vault, id: "", display_name: "" } },
  );
}

/**
 * List fields synced on save (`vault_config_save` / `vault_rename`): `[vault]`,
 * and the Overwriting mode, which Delete vault starts on and the Backups
 * window names.
 */
export interface VaultSettingsListPatch {
  /** Effective vault id after save (may differ from the modal’s previous id when renamed). */
  id: string;
  displayName: string;
  order: number;
  hidden: boolean;
  overwrite: DeleteMode;
  /** Set after an Unlock effort change. Omitted saves leave the list row's effort. */
  kdf?: KdfCost;
}
