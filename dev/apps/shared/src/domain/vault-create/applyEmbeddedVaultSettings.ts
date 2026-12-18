import { parseDeleteMode } from "../delete-mode";
import {
  ENCRYPTED_FOLDER_SWITCHES,
  VAULT_BACKUP_LIST,
  VAULT_UNLOCKED_LIST,
  parseDeviceGroups,
  type EncryptedFolderSwitch,
} from "../folder-lists";
import { uniqueDisplayName } from "../vault/displayName";
import {
  AUTO_CLOSE_WHEN_BUSY,
  kdfChoiceFromCost,
  normalizeVaultClipboardSection,
  parseCompressionPreset,
  parseKdfCost,
} from "../vault-settings";
import type { KdfCost, VaultSettingsConfig } from "../vault-settings";
import { createVaultChoosesStoreSettings } from "../vault-settings/kdf";
import type { CreateVaultDraft } from "./types";

/**
 * The settings a file carries: every section but the folder lists, which
 * belong to each device and data folder, so a new vault keeps the draft's
 * unless the person keeps the file's ([`CarriedFolderLists`]).
 */
export type CarriedVaultSettings = Omit<VaultSettingsConfig, "unlocked_folder" | "backup"> & {
  unlocked_folder: Omit<VaultSettingsConfig["unlocked_folder"], "devices">;
  backup: Omit<VaultSettingsConfig["backup"], "devices">;
};

/** The unlocked folder and backup lists of every device a file's settings carry. */
export interface CarriedFolderLists {
  unlocked: VaultSettingsConfig["unlocked_folder"]["devices"];
  backup: VaultSettingsConfig["backup"]["devices"];
}

/** Settings read from a store zip, a backup zip, a `.7z`, or a plain-text `.zip`. */
export interface EmbeddedVaultSettings {
  settings: CarriedVaultSettings;
  /** `null` when the file carries no folder list. */
  folderLists: CarriedFolderLists | null;
  /** The unlock effort the file names; `null` when it names none. */
  kdf: KdfCost | null;
}

/** Draft as it was when the archive path was chosen, before this fill. */
export type EmbeddedSettingsSnapshot = CreateVaultDraft;

function unchanged<T>(current: T, snapshot: T, incoming: T): T {
  return JSON.stringify(current) === JSON.stringify(snapshot) ? incoming : current;
}

/**
 * Name the new vault after the vault an import file holds: the name its
 * settings hold, as the person typed it, or else an export's vault folder, the
 * id of the vault it came from (`vaultName` of `vault_import_probe`). It does
 * not follow the settings switch, and a name the person typed since the file
 * was chosen (`snapshot`) stays. A vault made from a backup in the Backups
 * window keeps its own name.
 */
export function applyImportVaultName(
  draft: CreateVaultDraft,
  vaultName: string,
  snapshot: EmbeddedSettingsSnapshot,
  existingDisplayNames: readonly string[],
): CreateVaultDraft {
  if (draft.importKind === "backup") return draft;
  const displayName = unchanged(
    draft.displayName,
    snapshot.displayName,
    uniqueDisplayName(vaultName, existingDisplayNames),
  );
  return displayName === draft.displayName ? draft : { ...draft, displayName };
}

/**
 * Copy embedded vault settings onto a create draft. The name is not one of
 * them: it comes from the file ([`applyImportVaultName`]).
 *
 * A field changes only when it still matches `snapshot` (the draft when the
 * file was chosen). Password and group stay. Edits made before the read
 * returns stay.
 */
export function applyEmbeddedVaultSettings(
  draft: CreateVaultDraft,
  embedded: EmbeddedVaultSettings,
  snapshot: EmbeddedSettingsSnapshot,
): CreateVaultDraft {
  const source = embedded.settings;
  const security = {
    overwrite: source.security.overwrite,
    hide_sizes: source.security.hide_sizes,
  };
  const next: CreateVaultDraft = {
    ...draft,
    hidden: unchanged(draft.hidden, snapshot.hidden, source.vault.hidden),
    order: unchanged(draft.order, snapshot.order, source.vault.order),
    storage: unchanged(draft.storage, snapshot.storage, { ...source.storage }),
    unlocked_folder: unchanged(draft.unlocked_folder, snapshot.unlocked_folder, {
      ...source.unlocked_folder,
      devices: draft.unlocked_folder.devices,
    }),
    backup: unchanged(draft.backup, snapshot.backup, {
      ...source.backup,
      devices: draft.backup.devices,
    }),
    auto_close: unchanged(draft.auto_close, snapshot.auto_close, { ...source.auto_close }),
    clipboard: unchanged(draft.clipboard, snapshot.clipboard, { ...source.clipboard }),
    security: unchanged(draft.security, snapshot.security, security),
    seven_zip: unchanged(draft.seven_zip, snapshot.seven_zip, { ...source.seven_zip }),
    file_manager: unchanged(draft.file_manager, snapshot.file_manager, { ...source.file_manager }),
    archiveKdf: embedded.kdf,
  };
  if (embedded.kdf && createVaultChoosesStoreSettings(next)) {
    next.kdf = unchanged(draft.kdf, snapshot.kdf, kdfChoiceFromCost(embedded.kdf));
  }
  return next;
}

/** The folder lists `draft` holds now. */
export function draftFolderLists(draft: CreateVaultDraft): CarriedFolderLists {
  return { unlocked: draft.unlocked_folder.devices, backup: draft.backup.devices };
}

function withFolderLists(draft: CreateVaultDraft, lists: CarriedFolderLists): CreateVaultDraft {
  return {
    ...draft,
    unlocked_folder: { ...draft.unlocked_folder, devices: lists.unlocked },
    backup: { ...draft.backup, devices: lists.backup },
  };
}

/**
 * Put the folder lists a file carries in `draft`, every device's: the person
 * turned on keeping them. They take the place of the draft's lists.
 */
export function applyCarriedFolderLists(
  draft: CreateVaultDraft,
  lists: CarriedFolderLists,
): CreateVaultDraft {
  return withFolderLists(draft, lists);
}

/**
 * Take a file's folder lists back out of `draft`: each list goes back to
 * `before` (what the draft held when they went in) only while it still holds
 * what `applied` put there, so an edit made since stays.
 */
export function revertCarriedFolderLists(
  draft: CreateVaultDraft,
  applied: CarriedFolderLists,
  before: CarriedFolderLists,
): CreateVaultDraft {
  return withFolderLists(draft, {
    unlocked: unchanged(draft.unlocked_folder.devices, applied.unlocked, before.unlocked),
    backup: unchanged(draft.backup.devices, applied.backup, before.backup),
  });
}

/** Fields `applyEmbeddedVaultSettings` may change, besides `archiveKdf`. */
const EMBEDDED_DRAFT_FIELDS = [
  "hidden",
  "order",
  "storage",
  "unlocked_folder",
  "backup",
  "auto_close",
  "clipboard",
  "security",
  "seven_zip",
  "file_manager",
  "kdf",
] as const satisfies readonly (keyof CreateVaultDraft)[];

/**
 * Take a file's settings back out of a draft: the person turned them off, or
 * chose another file. A field goes back to `snapshot` only while it still holds
 * what `applied` put there, so an edit made since stays.
 */
export function revertEmbeddedVaultSettings(
  draft: CreateVaultDraft,
  applied: CreateVaultDraft,
  snapshot: EmbeddedSettingsSnapshot,
): CreateVaultDraft {
  const restore = <K extends (typeof EMBEDDED_DRAFT_FIELDS)[number]>(field: K) => ({
    [field]: unchanged(draft[field], applied[field], snapshot[field]),
  });
  return Object.assign(
    { ...draft, archiveKdf: null },
    ...EMBEDDED_DRAFT_FIELDS.map(restore),
  ) as CreateVaultDraft;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function bool(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function oneOf<T extends string>(value: string, allowed: readonly T[]): T | null {
  return allowed.includes(value as T) ? (value as T) : null;
}

/** Parse `vault_import_probe` settings. Incomplete objects are ignored. */
export function parseEmbeddedVaultSettings(
  record: Record<string, unknown>,
): EmbeddedVaultSettings | null {
  if (!isRecord(record.settings)) return null;
  const settings = record.settings;
  if (!isRecord(settings.vault) || !isRecord(settings.storage)) return null;
  const unlocked = isRecord(settings.unlocked_folder) ? settings.unlocked_folder : {};
  const clipboard = isRecord(settings.clipboard) ? settings.clipboard : {};
  if (
    !isRecord(settings.backup) ||
    !isRecord(settings.security) ||
    !isRecord(settings.auto_close)
  ) {
    return null;
  }
  if (!isRecord(settings.seven_zip) || !isRecord(settings.file_manager)) return null;
  const displayName = str(settings.vault.display_name);
  const mode = oneOf(str(settings.storage.mode) ?? "", ["encrypted", "plain_text"] as const);
  const plainFiles =
    oneOf(str(settings.storage.plain_files) ?? "", ["chosen", "whole"] as const) ?? "chosen";
  const retention = oneOf(str(settings.backup.retention) ?? "", ["keep_last", "keep_all"] as const);
  const whenBusy = oneOf(str(settings.auto_close.when_busy) ?? "", AUTO_CLOSE_WHEN_BUSY) ?? "wait";
  if (!displayName || !mode || !retention) {
    return null;
  }
  const keepLast = num(settings.backup.keep_last);
  const idle = num(settings.auto_close.idle_minutes);
  const order = num(settings.vault.order);
  if (keepLast === null || idle === null || order === null) {
    return null;
  }
  const enabled = bool(settings.backup.enabled);
  const skipUnchanged = bool(settings.backup.skip_unchanged);
  const keepCurrent = bool(settings.backup.keep_current);
  const hidden = bool(settings.vault.hidden);
  const autoEnabled = bool(settings.auto_close.enabled);
  const encryptNames = bool(settings.seven_zip.encrypt_file_names);
  const confirmDelete = bool(settings.file_manager.confirm_delete);
  if (
    enabled === null ||
    skipUnchanged === null ||
    keepCurrent === null ||
    hidden === null ||
    autoEnabled === null ||
    encryptNames === null ||
    confirmDelete === null
  ) {
    return null;
  }
  const unlockedGroups = parseDeviceGroups(unlocked.devices, VAULT_UNLOCKED_LIST);
  const backupGroups = parseDeviceGroups(settings.backup.devices, VAULT_BACKUP_LIST);
  const carriesLists =
    Object.keys(unlockedGroups).length > 0 || Object.keys(backupGroups).length > 0;
  return {
    kdf: parseKdfCost(record.kdf),
    folderLists: carriesLists ? { unlocked: unlockedGroups, backup: backupGroups } : null,
    settings: {
      vault: {
        id: str(settings.vault.id) ?? "",
        display_name: displayName,
        order,
        hidden,
      },
      storage: { mode, plain_files: plainFiles },
      unlocked_folder: {
        when_encrypted:
          oneOf<EncryptedFolderSwitch>(
            str(unlocked.when_encrypted) ?? "",
            ENCRYPTED_FOLDER_SWITCHES,
          ) ?? "inherit",
        confirm_changes: bool(unlocked.confirm_changes) ?? true,
      },
      backup: {
        enabled,
        retention,
        keep_last: keepLast,
        skip_unchanged: skipUnchanged,
        keep_current: keepCurrent,
      },
      // A value Upriv does not know, or none, reads as the default, as core reads a stored one.
      security: {
        overwrite: parseDeleteMode(settings.security.overwrite),
        hide_sizes: bool(settings.security.hide_sizes) ?? true,
      },
      auto_close: {
        enabled: autoEnabled,
        idle_minutes: idle,
        when_busy: whenBusy,
      },
      clipboard: normalizeVaultClipboardSection(clipboard),
      file_manager: {
        confirm_delete: confirmDelete,
        confirm_suspicious_links: settings.file_manager.confirm_suspicious_links !== false,
      },
      seven_zip: {
        encrypt_file_names: encryptNames,
        compression: parseCompressionPreset(settings.seven_zip.compression),
      },
    },
  };
}
