import { formatIsoDate } from "../format/datetime";

export function formatBackupDate(iso: string, locale: string): string {
  return formatIsoDate(iso, locale);
}

/** Longest name of a backup, in characters (core `BACKUP_NAME_MAX_CHARS`). */
export const BACKUP_NAME_MAX_CHARS = 80;

/**
 * A backup name as typed, trimmed and capped. Core turns characters a system
 * refuses into `_`; an empty name takes the name away.
 */
export function normalizeBackupName(name: string): string {
  return Array.from(name.trim()).slice(0, BACKUP_NAME_MAX_CHARS).join("");
}

/** The file part of a backup key (`<folder>/[saves/]<file>`). */
function keyFileName(key: string): string {
  return key.slice(key.lastIndexOf("/") + 1);
}

const NAMED_BACKUP_FILE_RE = /^\d{14}-[a-z0-9-]+ (.+)\.zip$/;

/**
 * Stem for exporting a single backup: `<name>-backup` when named, or
 * `<stamp>-<id>-backup` when unnamed.
 */
function singleBackupExportStem(fileName: string): string {
  const named = NAMED_BACKUP_FILE_RE.exec(fileName)?.[1]?.trim() ?? "";
  const base =
    named && named !== "." && named !== ".." && !named.includes("/") && !named.includes("\\")
      ? named
      : fileName.replace(/\.zip$/, "");
  return `${base}-backup`;
}

/**
 * The file an export of the backups `keys` writes into its folder: one named
 * backup exports as `<name>-backup.zip`, one unnamed backup exports as
 * `<stamp>-<id>-backup.zip`, and several go into `upriv-backups-<id>.zip`.
 * While that name is taken core adds the next free `number` after an
 * underscore (`{stem}_2.zip`, `export_backups`).
 */
export function backupExportFilename(keys: readonly string[], vaultId: string, number = 1): string {
  const stem =
    keys.length === 1
      ? singleBackupExportStem(keyFileName(keys[0]))
      : `upriv-backups-${vaultId.trim()}`;
  return number > 1 ? `${stem}_${number}.zip` : `${stem}.zip`;
}

/**
 * The row that shows an export of `keys`: one backup grows its own row.
 * `null` for several, which show above the list, under the toolbar.
 */
export function backupExportRowKey(keys: readonly string[]): string | null {
  return keys.length === 1 ? keys[0] : null;
}
