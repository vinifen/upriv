import type { I18nKey } from "../../i18n/catalog";
import type { TabContent, TabContents } from "../file-manager/tabContents";
import { isRpcError } from "../core-rpc/errors";
import { VAULT_ERROR_CODES } from "../vault/errors/codes";
import { treeOfPaths } from "./partialTree";
import { ancestorFolderPaths } from "./treeOps";
import { nodeRows, visibleTreeRows, type VisibleTreeRow } from "./treeUtils";
import { isFileProblem, type FileProblem, type ProblemFileEntry } from "./types";

/** The explorer's mark: a file that cannot be read, or a folder above one. */
export type FileProblemMark = FileProblem | "inside";

export const FILE_PROBLEM_MARK_I18N_KEYS = {
  missing: "modal.file_manager.explorer.problem_missing",
  damaged: "modal.file_manager.explorer.problem_damaged",
  disk_error: "modal.file_manager.explorer.problem_disk_error",
  inside: "modal.file_manager.explorer.problem_inside",
} as const satisfies Record<FileProblemMark, I18nKey>;

/** What the editor says about a file it cannot open. */
export const FILE_PROBLEM_BODY_I18N_KEYS = {
  missing: "modal.file_manager.viewer.problem_missing_body",
  damaged: "modal.file_manager.viewer.problem_damaged_body",
  disk_error: "modal.file_manager.viewer.problem_disk_error_body",
} as const satisfies Record<FileProblem, I18nKey>;

/**
 * Why a read failed when core could not read the file's data
 * (`vault_file_unreadable`); null for any other failure.
 */
export function fileProblemOfError(error: unknown): FileProblem | null {
  if (!isRpcError(error) || error.code !== VAULT_ERROR_CODES.FILE_UNREADABLE) return null;
  const details = error.details;
  const problem =
    typeof details === "object" && details !== null
      ? (details as { problem?: unknown }).problem
      : undefined;
  // Core always says which; an answer without it still means the file is unreadable.
  return isFileProblem(problem) ? problem : "damaged";
}

/** The files of a vault tree that cannot be read in full. */
export interface TreeFileProblems {
  /** Each marked file by path, in tree order. */
  files: ReadonlyMap<string, FileProblem>;
  /** Every folder above a marked file. The root is not one of them. */
  folders: ReadonlySet<string>;
}

/**
 * The marked files (`vault_fs_problems`) and the folders that lead to them;
 * null when every file reads, so a healthy vault keeps nothing.
 */
export function treeFileProblems(files: readonly ProblemFileEntry[]): TreeFileProblems | null {
  if (files.length === 0) return null;
  const byPath = new Map<string, FileProblem>();
  const folders = new Set<string>();
  for (const { path, problem } of files) {
    byPath.set(path, problem);
    for (const folder of ancestorFolderPaths(path)) {
      if (folder !== "/") folders.add(folder);
    }
  }
  return { files: byPath, folders };
}

/**
 * Why the editor cannot show `path`: what its read found, or the tree's mark
 * while no read has landed. A read that loaded the file wins over the mark,
 * since core clears the mark of a file it reads in full. A PDF, audio, or video
 * the disk failed to read once opens too: its viewer reads by range, and says
 * so itself when the disk still fails.
 */
export function editorFileProblem(
  problems: TreeFileProblems | null,
  path: string,
  content: TabContent | undefined,
): FileProblem | null {
  if (content?.state === "loaded") return null;
  if (content?.state === "failed" && content.problem) return content.problem;
  const mark = problems?.files.get(path) ?? null;
  return mark === "disk_error" && content?.state === "ranged" ? null : mark;
}

/**
 * True when an open tab read in full a file the tree still marks: core
 * cleared that mark, so the tree is behind and should be fetched again.
 */
export function treeMarkBehindRead(
  problems: TreeFileProblems | null,
  contents: TabContents,
): boolean {
  if (!problems) return false;
  return Object.entries(contents).some(
    ([path, content]) => content.state === "loaded" && problems.files.has(path),
  );
}

/** The mark the explorer shows on the row at `path`, if any. */
export function fileProblemMark(
  problems: TreeFileProblems | null,
  path: string,
): FileProblemMark | null {
  if (!problems) return null;
  return problems.files.get(path) ?? (problems.folders.has(path) ? "inside" : null);
}

/**
 * The explorer's rows while it shows only the files that cannot be read: those
 * files and the folders above them, laid out from their paths. The folders
 * follow the explorer's own expanded state, which showing this view opens.
 */
export function fileProblemRows(
  rootName: string,
  problems: TreeFileProblems,
  expandedPaths: readonly string[],
): VisibleTreeRow[] {
  const tree = treeOfPaths(
    rootName,
    [...problems.files.keys()].map((path) => ({ path, type: "file" as const })),
  );
  return nodeRows(visibleTreeRows(tree, expandedPaths));
}
