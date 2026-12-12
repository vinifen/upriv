import type { I18nKey } from "../../i18n/catalog";

/** The file an unclaimed blob holds, as an index of this vault named it. */
export interface UnclaimedFile {
  /** Where it was, as a file manager path. */
  path: string;
  size: number;
  /** Unix epoch milliseconds. */
  modifiedAt: number;
  /** When the file the tree holds at that path last changed; null when no file is there. */
  currentModifiedAt: number | null;
}

/**
 * Data the vault found with no file of its tree naming it, kept in its
 * `unclaimed/` folder until the person puts it back or deletes it
 * (`vault_fs_unclaimed_list`).
 */
export interface UnclaimedItem {
  /** What put back and delete take. */
  name: string;
  /** Bytes it takes on disk. */
  size: number;
  /** When the unlock found it unclaimed, Unix epoch milliseconds. */
  foundAt: number;
  /** The file it holds; null for a piece no index names, which cannot be read. */
  file: UnclaimedFile | null;
}

/** An unclaimed item that holds a file the person can put back. */
export type UnclaimedFileItem = UnclaimedItem & { file: UnclaimedFile };

/** What the vault found unclaimed: files to put back, and pieces that cannot be read. */
export interface UnclaimedSummary {
  files: UnclaimedFileItem[];
  pieces: UnclaimedItem[];
  /** Bytes of every piece. */
  pieceBytes: number;
}

/** How an unclaimed file compares with the file at its path now, by when each last changed. */
export type UnclaimedFileStanding = "absent" | "newer" | "older" | "same_time";

export const UNCLAIMED_FILE_STANDING_I18N_KEYS = {
  absent: "modal.file_manager.unclaimed.standing_absent",
  newer: "modal.file_manager.unclaimed.standing_newer",
  older: "modal.file_manager.unclaimed.standing_older",
  same_time: "modal.file_manager.unclaimed.standing_same_time",
} as const satisfies Record<UnclaimedFileStanding, I18nKey>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function parseUnclaimedFile(raw: unknown): UnclaimedFile | null {
  if (!isRecord(raw) || typeof raw.path !== "string" || !raw.path) return null;
  if (!isCount(raw.size) || !isCount(raw.modifiedAt)) return null;
  return {
    path: raw.path,
    size: raw.size,
    modifiedAt: raw.modifiedAt,
    currentModifiedAt: isCount(raw.currentModifiedAt) ? raw.currentModifiedAt : null,
  };
}

/** The `items` of a `vault_fs_unclaimed_list` answer. Entries it cannot read are left out. */
export function parseUnclaimedItems(raw: unknown): UnclaimedItem[] {
  if (!isRecord(raw) || !Array.isArray(raw.items)) return [];
  const items: UnclaimedItem[] = [];
  for (const item of raw.items) {
    if (!isRecord(item) || typeof item.name !== "string" || !item.name) continue;
    if (!isCount(item.size) || !isCount(item.foundAt)) continue;
    items.push({
      name: item.name,
      size: item.size,
      foundAt: item.foundAt,
      file: parseUnclaimedFile(item.file),
    });
  }
  return items;
}

function holdsFile(item: UnclaimedItem): item is UnclaimedFileItem {
  return item.file !== null;
}

/** The unclaimed items split for the file manager; null when nothing is unclaimed. */
export function unclaimedSummary(items: readonly UnclaimedItem[]): UnclaimedSummary | null {
  if (items.length === 0) return null;
  const files = items.filter(holdsFile);
  const pieces = items.filter((item) => !holdsFile(item));
  const pieceBytes = pieces.reduce((sum, piece) => sum + piece.size, 0);
  return { files, pieces, pieceBytes };
}

export function unclaimedFileStanding(file: UnclaimedFile): UnclaimedFileStanding {
  if (file.currentModifiedAt === null) return "absent";
  if (file.modifiedAt === file.currentModifiedAt) return "same_time";
  return file.modifiedAt > file.currentModifiedAt ? "newer" : "older";
}
