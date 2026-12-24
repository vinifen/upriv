export type FileTreeNodeType = "file" | "folder";

/**
 * What keeps a file from being read in full: its data is gone (`missing`),
 * fails its integrity check (`damaged`), or sits on a part of the disk that
 * does not read (`disk_error`). The file stays in the vault, marked, until it
 * reads in full, is deleted, or is written again.
 */
export type FileProblem = "missing" | "damaged" | "disk_error";

export function isFileProblem(value: unknown): value is FileProblem {
  return value === "missing" || value === "damaged" || value === "disk_error";
}

/** How much of an entry a vault of chosen files holds in its plain-text folder. */
export type FolderPresence = "all" | "some" | "none";

/**
 * One entry of the explorer's tree. A folder with `children` has been listed
 * by core; one without is not loaded yet, and nothing is known under it.
 */
export interface FileTreeNode {
  name: string;
  type: FileTreeNodeType;
  children?: FileTreeNode[];
  /** In the plain-text folder right now. Only a vault of chosen files sets it. */
  inFolder?: boolean;
  /** Folders of a vault of chosen files: how much of the files under it the folder holds. */
  presence?: FolderPresence;
  /** Files only: why this file cannot be read in full. */
  problem?: FileProblem;
}

/** One folder as core listed it (`vault_fs_list`): its direct children, not loaded below. */
export interface FolderListing {
  path: string;
  name: string;
  /** Null when the path is gone or is a file. */
  children: FileTreeNode[] | null;
  inFolder?: boolean;
  presence?: FolderPresence;
}

/** A `vault_fs_list` answer, from one snapshot of the vault. */
export interface FolderListings {
  revision: number;
  /** How many files of the whole vault cannot be read in full. */
  problems: number;
  folders: FolderListing[];
}

/** A `vault_fs_search` answer: the matches and the folders that lead to them. */
export interface TreeSearchResult {
  revision: number;
  tree: FileTreeNode;
  /** More entries matched than the answer names. */
  truncated: boolean;
}

/** A file that cannot be read in full. */
export interface ProblemFileEntry {
  path: string;
  problem: FileProblem;
}

/** Where a file or folder a move took went (`vault_fs_move`). */
export interface MovedPath {
  from: string;
  to: string;
}

/** What each asked path is now (`vault_fs_stat`): a file, a folder, or gone (`null`). */
export type PathKinds = ReadonlyMap<string, FileTreeNodeType | null>;

export type VaultFileLanguage =
  "markdown" | "text" | "shell" | "env" | "image" | "pdf" | "video" | "audio" | "binary";

export interface VaultFileContent {
  content: string;
  language: VaultFileLanguage;
}

/**
 * How the file manager shows a file, which sets the RAM core weighs its
 * preview at: text and images whole, a PDF by its length, audio and video by
 * the player's window, whatever their length.
 */
export type PreviewKind = "text" | "image" | "pdf" | "media";

/**
 * `vault_fs_preview_fits`: whether free RAM holds the file's preview, its size,
 * and its stamp (the same stamp, the same bytes; empty when the path holds no file).
 */
export interface PreviewFit {
  fits: boolean;
  size: number;
  stamp: string;
}
