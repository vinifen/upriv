import type { I18nKey } from "../../i18n/catalog";
import type { I18nParams } from "../../i18n/types";
import { listChanges } from "./changes";
import { folderShownName } from "./paths";
import { parseFolderState, type FolderState } from "./switches";
import {
  APP_BACKUP_LIST,
  APP_UNLOCKED_LIST,
  VAULT_BACKUP_LIST,
  VAULT_UNLOCKED_LIST,
  type AppBackupChoice,
  type AppBackupFolders,
  type AppUnlockedChoice,
  type AppUnlockedFolders,
  type DeviceGroups,
  type DeviceId,
  type ListChanges,
  type VaultBackupChoice,
  type VaultUnlockedChoice,
  type VaultUnlockedFolder,
} from "./types";

/** What an app settings save changes in the app's lists (`lists` of `app_settings_save`). */
export interface AppListChanges {
  unlockedFolders: ListChanges<AppUnlockedChoice>;
  backupFolders: ListChanges<AppBackupChoice>;
}

/** What a vault settings save changes in the vault's lists (`lists` of `vault_settings_save`). */
export interface VaultListChanges {
  unlockedFolder: ListChanges<VaultUnlockedChoice>;
  backup: ListChanges<VaultBackupChoice>;
}

/** A folder that did not take the name the person gave it, and keeps its own. */
export interface UnchangedName {
  path: string;
  reason: FolderState;
}

/** What a save did beyond its own file. */
export interface ListsSaved {
  deviceRegistryPending?: boolean;
  /**
   * Ids of vaults whose `vault_settings.toml` kept its previous content: a device
   * group removed in App settings did not change there, and
   * that vault's own settings can make the change.
   */
  unchangedVaults: string[];
  /** The folders that kept their name. The rest of the save went through. */
  unchangedNames: UnchangedName[];
}

export const NO_LISTS_SAVED: ListsSaved = { unchangedVaults: [], unchangedNames: [] };

/** An app settings save that leaves the lists as they are. */
export const NO_APP_LIST_CHANGES: AppListChanges = {
  unlockedFolders: { groups: {} },
  backupFolders: { groups: {} },
};

/** A vault settings save that leaves the lists as they are. */
export const NO_VAULT_LIST_CHANGES: VaultListChanges = {
  unlockedFolder: { groups: {} },
  backup: { groups: {} },
};

function withoutHere<F extends string>(changes: ListChanges<F>, hereId: DeviceId | null) {
  if (!hereId || !(hereId in changes.groups)) return changes;
  const groups = { ...changes.groups };
  delete groups[hereId];
  return { groups };
}

/** Which of this device's groups a gate keeps as they are: a change set leaves them out. */
export interface ListLocks {
  /** This device's unlocked folder group (the app's: `no_open_session`; a vault's: `vault_quiet`). */
  unlockedHere: boolean;
}

interface AppLists {
  unlocked_folders: AppUnlockedFolders;
  backup_folders: AppBackupFolders;
}

interface VaultLists {
  unlocked_folder: VaultUnlockedFolder;
  backup: { devices: DeviceGroups<VaultBackupChoice> };
}

/** The device groups of the two lists a settings window holds. */
export interface SettingsLists {
  unlocked_folder: DeviceGroups<string>;
  backup_folder: DeviceGroups<string>;
}

export function appFolderLists(settings: AppLists): SettingsLists {
  return {
    unlocked_folder: settings.unlocked_folders.devices,
    backup_folder: settings.backup_folders.devices,
  };
}

/** `null` while the vault's settings load. */
export function vaultFolderLists(settings: VaultLists | null): SettingsLists {
  return {
    unlocked_folder: settings?.unlocked_folder.devices ?? {},
    backup_folder: settings?.backup.devices ?? {},
  };
}

/** The app's lists as a save sends them: what changed from `saved` to `draft`. */
export function appListChanges(
  saved: AppLists,
  draft: AppLists,
  hereId: DeviceId | null,
  locks: ListLocks,
): AppListChanges {
  const unlocked = listChanges(
    saved.unlocked_folders.devices,
    draft.unlocked_folders.devices,
    APP_UNLOCKED_LIST,
  );
  return {
    unlockedFolders: locks.unlockedHere ? withoutHere(unlocked, hereId) : unlocked,
    backupFolders: listChanges(
      saved.backup_folders.devices,
      draft.backup_folders.devices,
      APP_BACKUP_LIST,
    ),
  };
}

/** A vault's lists as a save sends them: what changed from `saved` to `draft`. */
export function vaultListChanges(
  saved: VaultLists,
  draft: VaultLists,
  hereId: DeviceId | null,
  locks: ListLocks,
): VaultListChanges {
  const unlocked = listChanges(
    saved.unlocked_folder.devices,
    draft.unlocked_folder.devices,
    VAULT_UNLOCKED_LIST,
  );
  return {
    unlockedFolder: locks.unlockedHere ? withoutHere(unlocked, hereId) : unlocked,
    backup: listChanges(saved.backup.devices, draft.backup.devices, VAULT_BACKUP_LIST),
  };
}

export function isEmptyAppListChanges(changes: AppListChanges): boolean {
  return (
    Object.keys(changes.unlockedFolders.groups).length === 0 &&
    Object.keys(changes.backupFolders.groups).length === 0
  );
}

export function isEmptyVaultListChanges(changes: VaultListChanges): boolean {
  return (
    Object.keys(changes.unlockedFolder.groups).length === 0 &&
    Object.keys(changes.backup.groups).length === 0
  );
}

type Translate = (key: I18nKey, params?: I18nParams) => string;

/**
 * Everything a save left beyond its own file, as one message, or null. A
 * toast replaces the one before it, so one save's notices share one toast.
 */
export function listsSavedNotice(
  saved: ListsSaved,
  t: Translate,
  vaultName: (id: string) => string,
): string | null {
  const parts: string[] = [];
  if (saved.deviceRegistryPending) parts.push(t("folder_list.toast.registry_pending"));
  if (saved.unchangedVaults.length > 0) {
    parts.push(
      t("folder_list.toast.vaults_unchanged", {
        names: saved.unchangedVaults.map(vaultName).join(", "),
      }),
    );
  }
  parts.push(...unchangedNameNotices(saved.unchangedNames, t));
  return parts.length > 0 ? parts.join(" ") : null;
}

/** The folders that kept their name, a sentence each. */
export function unchangedNameNotices(names: readonly UnchangedName[], t: Translate): string[] {
  return names.map(({ path, reason }) =>
    t("folder_list.toast.name_unchanged", {
      path: folderShownName(path),
      reason: t(`folder_list.status.${reason}`),
    }),
  );
}

/** Read what a save reply says of the lists. */
export function parseListsSaved(raw: unknown): ListsSaved {
  const body = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const unchanged = Array.isArray(body.unchangedVaults) ? body.unchangedVaults : [];
  return {
    ...(body.deviceRegistryPending === true ? { deviceRegistryPending: true } : {}),
    unchangedVaults: unchanged.filter((id): id is string => typeof id === "string"),
    unchangedNames: parseUnchangedNames(body.unchangedNames),
  };
}

export function parseUnchangedNames(raw: unknown): UnchangedName[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item: unknown) => {
    if (typeof item !== "object" || item === null) return [];
    const { path, reason } = item as Record<string, unknown>;
    return typeof path === "string" ? [{ path, reason: parseFolderState(reason) }] : [];
  });
}
