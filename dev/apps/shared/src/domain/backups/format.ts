import { formatIsoDate } from "../format/datetime";
import { textForFileName, vaultIdIsValid } from "../vault/vaultId";
import type { BackupNameRoom, VaultBackupEntry } from "./types";

export function formatBackupDate(iso: string, locale: string): string {
  return formatIsoDate(iso, locale);
}

/** Longest name of a backup, in characters (core `BACKUP_NAME_MAX_CHARS`). */
export const BACKUP_NAME_MAX_CHARS = 80;

/**
 * Bytes of UTF-8 of the character `char`. A lone surrogate reaches core as
 * U+FFFD, three bytes.
 */
function utf8Bytes(char: string): number {
  const code = char.codePointAt(0) ?? 0;
  if (code < 0x80) return 1;
  if (code < 0x800) return 2;
  return code < 0x10000 ? 3 : 4;
}

/**
 * Whether `name` fits as a backup's name: at most `BACKUP_NAME_MAX_CHARS`
 * characters, and within `room`. Core trims a name, joins its spaces, and
 * turns characters a system refuses into `_`, which never lengthens it; the
 * one name it lengthens is a Windows device name, which takes `_` (`CON`
 * gives `CON_.zip`), and core refuses that one where the room ends
 * (`backup_name_too_long`).
 */
function backupNameFits(name: readonly string[], room: BackupNameRoom | null): boolean {
  if (name.length > BACKUP_NAME_MAX_CHARS) return false;
  if (!room) return true;
  let units = 0;
  let bytes = 0;
  for (const char of name) {
    units += char.length;
    bytes += utf8Bytes(char);
  }
  return units <= room.units && bytes <= room.bytes;
}

/**
 * `next`, a backup's name as typed after `previous`, kept to what fits, so
 * the field stops taking characters at the limit: of what was typed or
 * pasted, only as much as fits stays. A `previous` that does not fit itself
 * is cut at its end.
 */
export function fitBackupName(
  previous: string,
  typed: string,
  room: BackupNameRoom | null,
): string {
  const next = textForFileName(typed);
  const after = Array.from(next);
  if (backupNameFits(after, room)) return next;
  const before = Array.from(previous);
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) {
    start += 1;
  }
  let end = 0;
  while (
    end < before.length - start &&
    end < after.length - start &&
    before[before.length - 1 - end] === after[after.length - 1 - end]
  ) {
    end += 1;
  }
  const head = after.slice(0, start);
  const tail = after.slice(after.length - end);
  const added = after.slice(start, after.length - end);
  if (backupNameFits([...head, ...tail], room)) {
    let kept = added.length;
    while (!backupNameFits([...head, ...added.slice(0, kept), ...tail], room)) kept -= 1;
    return [...head, ...added.slice(0, kept), ...tail].join("");
  }
  let kept = after.length;
  while (!backupNameFits(after.slice(0, kept), room)) kept -= 1;
  return after.slice(0, kept).join("");
}

/**
 * How many characters a backup's name holds there, as the window says it:
 * `BACKUP_NAME_MAX_CHARS`, or fewer when its folder's path leaves less
 * room. A character outside ASCII takes more of it.
 */
export function backupNameMaxChars(room: BackupNameRoom | null): number {
  return room ? Math.min(BACKUP_NAME_MAX_CHARS, room.units, room.bytes) : BACKUP_NAME_MAX_CHARS;
}

/** What names the export of a backup: its stamp, its name, and the id its zip's folder holds. */
type ExportedBackup = Pick<VaultBackupEntry, "stamp" | "name" | "vaultId">;

/**
 * Stem for exporting a single backup, as core `single_backup_export_stem`:
 * `<name>-backup` when named (its name is its file name without `.zip`), or
 * `<stamp>-<id>-backup` when unnamed, with when it was written and the whole
 * id its zip's folder holds — or the vault's `vaultId` when that folder name
 * is no vault id (core `ZipMeta::id_or`).
 */
export function singleBackupExportStem(backup: ExportedBackup, vaultId: string): string {
  if (backup.name) return `${backup.name}-backup`;
  const id = vaultIdIsValid(backup.vaultId) ? backup.vaultId : vaultId.trim();
  return `${backup.stamp}-${id}-backup`;
}

/**
 * The file an export of `backups` from the vault `vaultId` writes into its
 * folder: one named backup exports as `<name>-backup.zip`, one unnamed
 * backup as `<stamp>-<id>-backup.zip`, and several go into
 * `<id>-backups.zip`. `keyCount` is the number of keys sent to core
 * (defaulting to `backups.length`), which decides between a single export and
 * a bundle. While that name is taken core adds the next free `number` after
 * an underscore (`{stem}_2.zip`, `export_backups`).
 */
export function backupExportFilename(
  backups: readonly ExportedBackup[],
  vaultId: string,
  number = 1,
  keyCount = backups.length,
): string {
  const stem =
    keyCount === 1 && backups.length === 1
      ? singleBackupExportStem(backups[0], vaultId)
      : `${vaultId.trim()}-backups`;
  return number > 1 ? `${stem}_${number}.zip` : `${stem}.zip`;
}

/**
 * The row that shows an export of `keys`: one backup grows its own row.
 * `null` for several, which show above the list, under the toolbar.
 */
export function backupExportRowKey(keys: readonly string[]): string | null {
  return keys.length === 1 ? keys[0] : null;
}
