import type {
  FolderListings,
  PathKinds,
  ProblemFileEntry,
  TreeSearchResult,
  UnclaimedItem,
  MovedPath,
  PreviewFit,
  VaultFileContent,
  VaultFileLanguage,
} from "../../domain/file-tree";
import type { OsFolderAnswer } from "../../domain/folder-lists";
import type { ImportRoomRequest } from "../../domain/vault-create/importRoom";

/** Slice-only byte source so large files never sit in RAM as one buffer. */
export interface VaultBinaryByteSource {
  /** Known length, `0` for empty, or `< 0` to stream until a short read. */
  size: number;
  slice(start: number, end: number): Promise<Uint8Array>;
}

/** A file still being written elsewhere stays in the folder and counts as `kept`. */
export interface FolderRemoval {
  removed: number;
  kept: number;
}

/**
 * What a delete of an open vault's files answered (`vault_fs_delete`,
 * `vault_fs_unclaimed_delete`): the tree revision after it, and whether the Stop
 * ended the overwrite of what it let go of, which then waits for the next
 * normal close.
 */
export interface FsDeleted {
  revision: number;
  stopped: boolean;
}

/**
 * How a delete from the file manager ended: `deleted`; `stopped`, gone, with
 * the rest of its overwrite left for the next normal close; `cancelled`,
 * stopped before core started it, so nothing went; or `failed`.
 */
export type FileDeleteEnd = "deleted" | "stopped" | "cancelled" | "failed";

/**
 * Open-vault workspace file tree. Mutations persist into `store/` via the
 * daemon / FFI. Path-kind helpers stay sync (extension only).
 */
export interface VaultFileSystemService {
  resetSession(vaultId: string): void;
  getTreeRevision(vaultId: string): Promise<number>;
  /** The direct children of each folder of `paths` (`vault_fs_list`), from one snapshot. */
  listFolders(vaultId: string, paths: readonly string[]): Promise<FolderListings>;
  /** The entries whose name holds `query` and the folders that lead to them (`vault_fs_search`). */
  searchTree(vaultId: string, query: string): Promise<TreeSearchResult>;
  /** Every file that cannot be read in full (`vault_fs_problems`). */
  listProblems(vaultId: string): Promise<ProblemFileEntry[]>;
  /** Whether each path is a file, a folder, or gone (`vault_fs_stat`). */
  statPaths(vaultId: string, paths: readonly string[]): Promise<PathKinds>;
  /**
   * A text file's text or an image's data URL. A PDF, audio, or video is read
   * by range, so it comes back empty.
   */
  getFileContent(vaultId: string, path: string): Promise<VaultFileContent | null>;
  /** Whether free RAM holds a preview of this file, with its size and stamp. */
  previewFits(vaultId: string, path: string): Promise<PreviewFit>;
  /** Up to `length` bytes of the file from `offset`; fewer at its end. */
  readRange(vaultId: string, path: string, offset: number, length: number): Promise<Uint8Array>;
  isFileEditable(vaultId: string, path: string): boolean;
  isFileViewable(vaultId: string, path: string): boolean;
  isFileImage(vaultId: string, path: string): boolean;
  /**
   * A PDF, audio, or video: its viewer reads it by range while it shows, so
   * its tab keeps only its size and stamp, never its bytes.
   */
  readsByRange(vaultId: string, path: string): boolean;
  setFileContent(vaultId: string, path: string, content: string): Promise<number>;
  createFile(vaultId: string, parentPath: string, baseName: string): Promise<string | null>;
  importFile(
    vaultId: string,
    parentPath: string,
    fileName: string,
    content: string,
  ): Promise<string | null>;
  importFileFromBytes(
    vaultId: string,
    parentPath: string,
    fileName: string,
    source: VaultBinaryByteSource,
  ): Promise<string | null>;
  /**
   * Daemon/FFI streams `osPath` into `store/` (no renderer/JSON file bytes),
   * as the job `job`. The file is in the sealed index when this resolves; a
   * stop rejects with `job_stopped` and leaves nothing of it. A file that
   * cannot be read rejects with `import_source_unreadable`, or with
   * `import_source_gone` when `sourceFolder`, the folder it came from (the
   * chosen folder, or the folder a chosen file sits in: `sourceFolderOf`),
   * no longer answers either.
   */
  importFileFromOsPath(
    vaultId: string,
    parentPath: string,
    fileName: string,
    osPath: string,
    sourceFolder: string,
    job: string,
  ): Promise<string | null>;
  /**
   * The room for a batch on the data folder's drive, before its first file:
   * the largest file the drive holds when one of the files is above it,
   * otherwise `null`. Files that do not fit reject with `import_space_short`.
   */
  importRoom(request: ImportRoomRequest): Promise<number | null>;
  createFolder(vaultId: string, parentPath: string, baseName: string): Promise<string | null>;
  ensureFolder(vaultId: string, parentPath: string, folderName: string): Promise<string | null>;
  renamePath(vaultId: string, path: string, newName: string): Promise<string | null>;
  /**
   * Delete `paths` in one seal as the job `job` (`vault_fs_delete`), whose
   * Stop (`job_stop`) ends the overwrite of what the delete lets go of. A
   * path gone already counts as deleted.
   */
  deletePaths(vaultId: string, paths: readonly string[], job: string): Promise<FileDeleteEnd>;
  /**
   * Move `fromPaths` into the folder `toFolderPath` in one seal
   * (`vault_fs_move`): where each top-most item went, in order. The first
   * item that cannot go refuses the whole move with core's error, and nothing
   * moves.
   */
  movePaths(
    vaultId: string,
    fromPaths: readonly string[],
    toFolderPath: string,
  ): Promise<MovedPath[]>;
  /**
   * Where `path` is in the OS: on the unlocked folder of an encrypted vault,
   * or in a plain-text vault's folder. `attaching` while the unlocked folder
   * is still being attached after the open; `none` with why there is none.
   */
  osPath(vaultId: string, path: string): Promise<OsFolderAnswer>;
  /** Put these paths in a plain-text vault's folder. Resolves to how many files go there. */
  sendToFolder(vaultId: string, paths: string[]): Promise<number>;
  /** Take these paths out of a plain-text vault's folder. The vault keeps them. */
  removeFromFolder(vaultId: string, paths: string[]): Promise<FolderRemoval>;
  /**
   * Run one immediate two-way sync pass for a plain-text vault's folder
   * (`vault_plain_sync`). Resolves without error for encrypted-directory vaults.
   */
  syncPlainFolder(vaultId: string): Promise<void>;
  /** Data the vault found unclaimed because no file of its tree names it. */
  getUnclaimed(vaultId: string): Promise<UnclaimedItem[]>;
  /**
   * Put these unclaimed files back into the tree. Resolves to where each one
   * is now (its own path, or a free name beside it when that path is taken)
   * and the tree revision.
   */
  putBackUnclaimed(
    vaultId: string,
    names: string[],
  ): Promise<{ paths: string[]; revision: number }>;
  /**
   * Delete these unclaimed items for good as the job `job`
   * (`vault_fs_unclaimed_delete`), whose Stop ends the overwrite as
   * `deletePaths`'s does.
   */
  deleteUnclaimed(vaultId: string, names: string[], job: string): Promise<FsDeleted>;
  /**
   * Put `text` on the system clipboard with the system's sensitive mark
   * (`vault_fs_clipboard_write`); the vault's close clears it while the
   * clipboard still holds it. Rejects with `clipboard_unavailable` where
   * there is no such clipboard, and `copyMarkedOrPlain` then copies it plainly.
   */
  copyText(vaultId: string, text: string): Promise<void>;
  languageFromPath(path: string): VaultFileLanguage;
}
