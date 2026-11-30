import {
  isFileProblem,
  type FileTreeNode,
  type FileTreeNodeType,
  type FolderListing,
  type FolderListings,
  type FolderPresence,
  type MovedPath,
  type PathKinds,
  type PreviewFit,
  type ProblemFileEntry,
  type TreeSearchResult,
} from "./types";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isFolderPresence(value: unknown): value is FolderPresence {
  return value === "all" || value === "some" || value === "none";
}

function revisionOf(raw: Record<string, unknown>): number {
  return typeof raw.revision === "number" && Number.isFinite(raw.revision) ? raw.revision : 0;
}

function marksOf(raw: Record<string, unknown>): Pick<FileTreeNode, "inFolder" | "presence"> {
  return {
    ...(typeof raw.inFolder === "boolean" ? { inFolder: raw.inFolder } : {}),
    ...(isFolderPresence(raw.presence) ? { presence: raw.presence } : {}),
  };
}

/**
 * Wire `FileTreeNode`. Missing or invalid input becomes an empty folder. A
 * folder keeps `children` only when the wire has them, so a listing's child
 * folder stays not loaded, unless core says it holds nothing (`empty`): that
 * one is loaded already, with no children.
 */
export function parseFileTreeNode(raw: unknown): FileTreeNode {
  if (!isRecord(raw)) {
    return { name: "", type: "folder", children: [] };
  }
  const name = typeof raw.name === "string" ? raw.name : "";
  const type = raw.type === "file" ? "file" : "folder";
  const marks = marksOf(raw);
  if (type === "file") {
    const fileMarks = typeof raw.inFolder === "boolean" ? { inFolder: raw.inFolder } : {};
    return isFileProblem(raw.problem)
      ? { name, type, ...fileMarks, problem: raw.problem }
      : { name, type, ...fileMarks };
  }
  if (Array.isArray(raw.children)) {
    return { name, type, children: raw.children.map(parseFileTreeNode), ...marks };
  }
  return raw.empty === true ? { name, type, children: [], ...marks } : { name, type, ...marks };
}

/** Wire `vault_fs_list` answer. */
export function parseFolderListings(raw: unknown): FolderListings {
  if (!isRecord(raw)) return { revision: 0, problems: 0, folders: [] };
  const folders: FolderListing[] = Array.isArray(raw.folders)
    ? raw.folders.filter(isRecord).map((folder) => ({
        path: typeof folder.path === "string" ? folder.path : "",
        name: typeof folder.name === "string" ? folder.name : "",
        children: Array.isArray(folder.children) ? folder.children.map(parseFileTreeNode) : null,
        ...marksOf(folder),
      }))
    : [];
  const problems = typeof raw.problems === "number" && raw.problems > 0 ? raw.problems : 0;
  return { revision: revisionOf(raw), problems, folders };
}

/** Wire `vault_fs_search` answer. */
export function parseTreeSearchResult(raw: unknown): TreeSearchResult {
  if (!isRecord(raw)) {
    return { revision: 0, tree: parseFileTreeNode(null), truncated: false };
  }
  return {
    revision: revisionOf(raw),
    tree: parseFileTreeNode(raw.tree),
    truncated: raw.truncated === true,
  };
}

/** Wire `vault_fs_problems` answer. */
export function parseProblemFiles(raw: unknown): { revision: number; files: ProblemFileEntry[] } {
  if (!isRecord(raw)) return { revision: 0, files: [] };
  const files: ProblemFileEntry[] = [];
  for (const entry of Array.isArray(raw.files) ? raw.files : []) {
    if (isRecord(entry) && typeof entry.path === "string" && isFileProblem(entry.problem)) {
      files.push({ path: entry.path, problem: entry.problem });
    }
  }
  return { revision: revisionOf(raw), files };
}

/** Wire `vault_fs_stat` answer. */
export function parsePathKinds(raw: unknown): PathKinds {
  const kinds = new Map<string, FileTreeNodeType | null>();
  if (!isRecord(raw) || !Array.isArray(raw.entries)) return kinds;
  for (const entry of raw.entries) {
    if (!isRecord(entry) || typeof entry.path !== "string") continue;
    kinds.set(entry.path, entry.type === "file" || entry.type === "folder" ? entry.type : null);
  }
  return kinds;
}

/**
 * Wire `vault_fs_move` answer: where each top-most item went, in the order
 * asked. An entry that is not a pair of paths is left out.
 */
export function parseMovedPaths(raw: unknown): { moved: MovedPath[]; revision: number } {
  if (!isRecord(raw)) return { moved: [], revision: 0 };
  const moved: MovedPath[] = [];
  for (const entry of Array.isArray(raw.moved) ? raw.moved : []) {
    if (isRecord(entry) && typeof entry.from === "string" && typeof entry.to === "string") {
      moved.push({ from: entry.from, to: entry.to });
    }
  }
  return { moved, revision: revisionOf(raw) };
}

/** Wire `vault_fs_preview_fits` answer. A field that is missing reads as no room and no file. */
export function parsePreviewFit(raw: unknown): PreviewFit {
  if (!isRecord(raw)) return { fits: false, size: 0, stamp: "" };
  return {
    fits: raw.fits === true,
    size:
      typeof raw.size === "number" && Number.isSafeInteger(raw.size) && raw.size >= 0
        ? raw.size
        : 0,
    stamp: typeof raw.stamp === "string" ? raw.stamp : "",
  };
}
