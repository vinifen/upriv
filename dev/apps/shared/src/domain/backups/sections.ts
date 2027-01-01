import { DEFAULT_BACKUP_FOLDER } from "./types";
import type {
  BackupFolderInUse,
  BackupFolderRead,
  BackupsInFolder,
  VaultBackupDeleting,
  VaultBackupEntry,
} from "./types";
import type { DeviceRef } from "../device";
import type { FolderState } from "../folder-lists";

/** The pinned or the rotating backups of one folder. */
export interface BackupTierGroup {
  pinned: boolean;
  entries: VaultBackupEntry[];
  /** The key of each entry, in the same order. */
  keys: string[];
}

/** One collapsible section of the Backups window: every backup in one folder. */
export interface BackupListSection {
  /** The folder's key. */
  id: string;
  /** The next backup goes there, and it can take one. */
  inUse: boolean;
  /** Upriv writes no backup there and deletes none on its own. Never said of the default folder. */
  notInUse: boolean;
  /** The folder, as this device reaches it. */
  path: string;
  /** The device that wrote there; `null` for the default folder. */
  device: DeviceRef | null;
  /** `null` until the folder answers, or when the call about it failed. */
  status: FolderState | null;
  /** The folder itself answers, so what it holds can be shown there. */
  answers: boolean;
  /** It is on record and does not answer: Forget takes it off the list. */
  forgettable: boolean;
  error: unknown;
  reading: boolean;
  /** Pinned, then rotating; a tier with nothing in it is left out. */
  groups: BackupTierGroup[];
  /** Every key of the section, pinned first. */
  keys: string[];
  /** The zips whose delete started there and did not finish. */
  deleting: VaultBackupDeleting[];
  /** The zips there a newer Upriv wrote, which the section only counts. */
  tooNewCount: number;
  /** The zips there whose read failed, which the section only counts. */
  unreadableCount: number;
}

/** How much of a section is selected, for its select-all box. */
export type BackupSectionSelection = "none" | "some" | "all";

function tiers(entries: readonly VaultBackupEntry[]): BackupTierGroup[] {
  return [true, false].flatMap((pinned) => {
    const held = entries.filter((entry) => entry.pinned === pinned);
    return held.length > 0 ? [{ pinned, entries: held, keys: held.map((entry) => entry.key) }] : [];
  });
}

/**
 * A folder shows while it holds a backup, a zip whose delete did not finish,
 * one a newer Upriv wrote, or one whose read failed; while the call about it
 * fails; while it cannot be reached, so it can be retried or forgotten; and,
 * when the vault's record says it holds something, before it answers.
 * `isNext`: the next backup goes there.
 */
function isShown({ folder, listing, error }: BackupFolderRead, isNext: boolean): boolean {
  if (error !== null) return true;
  if (listing === null) return folder.recorded;
  return (
    listing.entries.length > 0 ||
    listing.deleting.length > 0 ||
    listing.tooNewCount > 0 ||
    listing.unreadableCount > 0 ||
    (listing.status !== "ok" && (folder.recorded || isNext))
  );
}

/**
 * The sections the window shows, in the order of `reads`. The folder in use
 * is known only once the folders before it in the lists answered: until then,
 * it is taken to be the one used last, the first of them.
 */
export function backupListSections(
  reads: readonly BackupFolderRead[],
  inUse: BackupFolderInUse | null,
): BackupListSection[] {
  const first = reads[0]?.folder.folder;
  return reads.flatMap((read) => {
    const { folder, listing, error, reading } = read;
    const id = folder.folder;
    const isNext = inUse?.folder === id;
    if (!isShown(read, isNext)) return [];
    const answers = listing?.status === "ok";
    const groups = tiers(listing?.entries ?? []);
    return [
      {
        id,
        inUse: isNext && inUse.status === "ok",
        notInUse: id !== DEFAULT_BACKUP_FOLDER && id !== (inUse?.folder ?? first),
        path: folder.path,
        device: folder.device,
        // The folder answers and yet cannot take the next backup, as on a full drive.
        status: answers && isNext ? inUse.status : (listing?.status ?? null),
        answers,
        forgettable: folder.recorded && listing !== null && !answers,
        error,
        reading,
        groups,
        keys: groups.flatMap((group) => group.keys),
        deleting: listing?.deleting ?? [],
        tooNewCount: listing?.tooNewCount ?? 0,
        unreadableCount: listing?.unreadableCount ?? 0,
      },
    ];
  });
}

/**
 * The folders outside the data folder where the device `deviceId` keeps the
 * vault's backups, and how many of it each holds that are not on record here.
 */
export function backupsNotOnRecord(
  reads: readonly BackupFolderRead[],
  deviceId: string,
): BackupsInFolder[] {
  return reads.flatMap(({ folder, listing }) => {
    if (!listing || folder.device?.id !== deviceId) return [];
    const count = listing.entries.filter((entry) => !entry.onRecord).length;
    return count > 0 ? [{ folder: folder.path, count }] : [];
  });
}

export function backupSectionSelection(
  keys: readonly string[],
  selected: ReadonlySet<string>,
): BackupSectionSelection {
  const count = keys.filter((key) => selected.has(key)).length;
  if (count === 0) return "none";
  return count === keys.length ? "all" : "some";
}

/**
 * The selection after a section's select-all: every key of the section on, or
 * every one off when they all were. Other sections keep theirs.
 */
export function toggleBackupSection(
  selected: ReadonlySet<string>,
  keys: readonly string[],
): Set<string> {
  const next = new Set(selected);
  const all = backupSectionSelection(keys, selected) === "all";
  for (const key of keys) {
    if (all) next.delete(key);
    else next.add(key);
  }
  return next;
}
