import { isPhoneSystem, type DeviceSystem } from "../device";
import { joinFolder } from "./paths";
import {
  SHARED_BACKUPS_CONTAINER,
  UNLOCKED_CONTAINER,
  type Choice,
  type DeviceGroup,
} from "./types";

/** Beside the data folder: the `upriv-unlocked` folder inside it, as `system` writes paths. */
export function besideFolder(system: DeviceSystem, dataFolder: string): string {
  return joinFolder(system, dataFolder, UNLOCKED_CONTAINER);
}

/**
 * Where the Data folder choice keeps backups, as `system` writes paths: the
 * vault's `upriv-backups/<id>` beside `.upriv`, or `upriv-backups`, which
 * holds every vault's, for the app's list and a vault being created.
 */
export function dataFolderBackupsFolder(
  system: DeviceSystem,
  dataFolder: string,
  vaultId: string | null,
): string {
  const container = joinFolder(system, dataFolder, SHARED_BACKUPS_CONTAINER);
  return vaultId ? joinFolder(system, container, vaultId) : container;
}

/**
 * The folder `choice` names in `group`: a row's path, or what `fixed` gives
 * for a fixed choice. `null` when the row is gone, or the fixed choice names
 * no folder here.
 */
export function choiceFolder<F extends string>(
  choice: Choice<F>,
  group: DeviceGroup<F> | undefined,
  fixed: (choice: F) => string | null,
): string | null {
  if (typeof choice !== "number") return fixed(choice);
  return group?.rows.find((row) => row.number === choice)?.path.trim() || null;
}

/**
 * The folders the app list's fixed choice names on this device, which no
 * row may repeat (core `app_fixed_folders`): the data folder, and Beside the
 * data folder in it. None while the data folder is not known.
 */
export function appUnlockedFixedFolders(system: DeviceSystem, dataFolder: string | null): string[] {
  return dataFolder ? [dataFolder, besideFolder(system, dataFolder)] : [];
}

/**
 * The folders the app backup list's fixed choice names here (core
 * `app_fixed_backup_folders`): the data folder in use, whose
 * `upriv-backups` holds each vault's zips, and that folder, where a row
 * would write beside them. None while the data folder is not known.
 */
export function appBackupFixedFolders(system: DeviceSystem, dataFolder: string | null): string[] {
  return dataFolder ? [dataFolder, dataFolderBackupsFolder(system, dataFolder, null)] : [];
}

/**
 * The folder Default names on this device, which no row of the data folder
 * list may repeat (core `fixed_folders`). None on a phone, whose Default is a
 * tree the platform mounts, not a path, or while it is not known.
 */
export function dataFolderFixedFolders(
  system: DeviceSystem,
  defaultFolder: string | null,
): string[] {
  return defaultFolder && !isPhoneSystem(system) ? [defaultFolder] : [];
}
