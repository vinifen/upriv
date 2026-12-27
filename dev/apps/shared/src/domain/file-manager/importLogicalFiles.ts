import {
  ensureImportFolders,
  importPathSegments,
  resolveImportDestination,
  type EnsureFolderFn,
} from "../file-tree/importPaths";
import { isSkippedOnImport, portableName } from "../file-tree/portableName";
import { isRpcError } from "../core-rpc/errors";
import { joinPath } from "../file-tree/treeUtils";
import { VAULT_ERROR_CODES } from "../vault/errors/codes";
import {
  importLeftOutList,
  importSourceReason,
  type ImportBlocked,
  type ImportBlockedItem,
  type ImportBlockReason,
  type ImportedFile,
  type ImportNotes,
} from "../vault-create/importBlocked";

export interface ImportLogicalFile {
  name: string;
  relativePath: string;
  /** Absolute OS path for daemon `vault_fs_import_os_file`. */
  osPath?: string;
}

/** How a batch ended. Its notes count only what got in, as core counts an import's. */
export interface ImportLogicalResult extends ImportNotes {
  importedPaths: string[];
  foldersToExpand: string[];
  /**
   * Files that could not be read on their way in, even when tried once more
   * after the rest, as the end window lists them. Each is dropped, and the
   * rest of the batch goes on.
   */
  leftOut: ImportBlocked;
  /**
   * The files the person's stop kept out, not started or cut short: counted,
   * never named. Zero for a batch that was not stopped.
   */
  notReached: number;
  /** The vault refused a file: the batch stopped there. */
  writeFailureName: string | null;
  /** What the person chose stopped answering: the batch stopped there. */
  sourceGone: boolean;
}

export interface ImportLogicalOptions<T extends ImportLogicalFile> {
  vaultId: string;
  parentPath: string;
  /**
   * The folders of the batch, by path as a file's, each after its parent. One
   * that holds no file is made too, once the files are in.
   */
  folders?: readonly string[];
  /**
   * The folder and the file calls answer `null` where a file's folder is
   * gone, as core refuses one (`PATH_NOT_FOUND`): that file is dropped.
   */
  ensureFolder: (
    vaultId: string,
    parentPath: string,
    name: string,
  ) => string | null | Promise<string | null>;
  /** Stream one file's bytes in, answering the path it took and whether it changed meanwhile. */
  importFile: (
    vaultId: string,
    parentPath: string,
    fileName: string,
    file: T,
  ) => ImportedFile | null | Promise<ImportedFile | null>;
  /** Called after each successful store, before the next file. */
  onImported?: (path: string, relativePath: string, index: number) => void | Promise<void>;
  /** Called once the destination is known, immediately before the write. */
  onImportStart?: (path: string, relativePath: string, index: number) => void;
  /** A started file that is dropped: left out, or its folder deleted meanwhile. */
  onImportDropped?: (path: string, relativePath: string, index: number) => void;
  /** Stop before starting the next file. The write already in flight still finishes. */
  signal?: AbortSignal;
  /**
   * How many files to send to core at once (`desktopImportsAtOnce`,
   * `phoneImportsAtOnce`). `1`, the default, keeps the batch serial.
   */
  importsAtOnce?: number;
  /**
   * Whether what the batch came from still answers, asked after a file is
   * gone or unreadable where core cannot tell (a phone's picked folder).
   * `false` ends the batch as `sourceGone`. Core answers
   * `import_source_gone` itself for a file it reads by its OS path.
   */
  sourceAnswers?: () => Promise<boolean>;
}

/**
 * Core refused the file because its folder was deleted while the batch ran.
 * The person removed that folder, so the file is dropped, not a failure, and
 * the rest of the batch goes on.
 */
function folderWasDeleted(error: unknown): boolean {
  return isRpcError(error) && error.code === VAULT_ERROR_CODES.PATH_NOT_FOUND;
}

function sourceWasGone(error: unknown): boolean {
  return isRpcError(error) && error.code === VAULT_ERROR_CODES.IMPORT_SOURCE_GONE;
}

/**
 * How one file of a batch ended. `not-reached` was never written because the
 * batch ended first (a stop, or a file that ended it); `folder-gone` was
 * dropped because its folder was deleted meanwhile; `skipped` is a path every
 * import leaves out, as core's walks do (`isSkippedOnImport`).
 */
type FileOutcome =
  | { kind: "not-reached" }
  | { kind: "folder-gone" }
  | { kind: "skipped" }
  | { kind: "imported"; file: ImportedFile }
  | { kind: "left-out"; reason: ImportBlockReason }
  | { kind: "write-fail" }
  | { kind: "source-gone" };

/** An outcome that ends the batch: no file is started after it. */
function endsBatch(outcome: FileOutcome): boolean {
  return outcome.kind === "write-fail" || outcome.kind === "source-gone";
}

/**
 * Read + write one OS/picker batch. Does not toast or dispatch workspace
 * actions. Up to `importsAtOnce` files overlap, with folders made in order. A
 * file that cannot be read is left out and the batch goes on; once the rest is
 * in, each such file is tried once more, one at a time. A stop names the files
 * already left out and does not try them again, and counts the files it kept
 * out, naming none (`notReached`). A vault that refuses a write, or what the
 * batch came from no longer answering, ends the batch.
 */
export async function importLogicalFiles<T extends ImportLogicalFile>(
  files: readonly T[],
  options: ImportLogicalOptions<T>,
): Promise<ImportLogicalResult> {
  const batch = { ...options, ensureFolder: ensureEachFolderOnce(options.ensureFolder) };
  const atOnce = options.importsAtOnce ?? 1;
  // Folder creation stays in order while writes overlap.
  let folderGate: Promise<void> = Promise.resolve();
  const resolve = (file: T) => {
    const run = () =>
      resolveImportDestination(
        batch.vaultId,
        batch.parentPath,
        file.relativePath,
        batch.ensureFolder,
      );
    const next = folderGate.then(run, run);
    folderGate = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const outcomes: FileOutcome[] = files.map(() => ({ kind: "not-reached" }));
  let cursor = 0;
  let stop = false;
  const halted = () => stop || options.signal?.aborted === true;
  const worker = async () => {
    while (!halted()) {
      const index = cursor;
      cursor += 1;
      const file = files[index];
      if (!file) return;
      const outcome = await importOne(file, index, batch, resolve, halted);
      outcomes[index] = outcome;
      if (endsBatch(outcome)) stop = true;
    }
  };
  if (files.length > 0) {
    await Promise.all(Array.from({ length: Math.min(atOnce, files.length) }, () => worker()));
  }

  // Once the rest is in, each file left out is tried once more, one at a time.
  for (const [index, outcome] of outcomes.entries()) {
    if (halted()) break;
    const file = files[index];
    if (outcome.kind !== "left-out" || !file) continue;
    const again = await importOne(file, index, batch, resolve, halted);
    outcomes[index] = again;
    if (endsBatch(again)) stop = true;
  }

  const folders: string[] = [];
  let folderFailure: string | null = null;
  for (const folder of options.folders ?? []) {
    if (halted()) break;
    const segments = importPathSegments(folder);
    if (isSkippedOnImport(segments.join("/"))) continue;
    try {
      if (await ensureImportFolders(batch.vaultId, batch.parentPath, segments, batch.ensureFolder))
        folders.push(folder);
    } catch (error) {
      // One whose parent was deleted meanwhile is dropped, as a file is.
      if (folderWasDeleted(error)) continue;
      folderFailure = segments[segments.length - 1] ?? folder;
      stop = true;
    }
  }
  const result = summarize(files, outcomes, folders, options);
  return { ...result, writeFailureName: result.writeFailureName ?? folderFailure };
}

/**
 * Import one file of a batch. `halted` says the batch ended meanwhile, so a
 * file whose folder was only now ready is not started.
 */
async function importOne<T extends ImportLogicalFile>(
  file: T,
  index: number,
  options: ImportLogicalOptions<T>,
  resolve: (file: T) => Promise<{ parentPath: string; fileName: string } | null>,
  halted: () => boolean,
): Promise<FileOutcome> {
  if (isSkippedOnImport(importPathSegments(file.relativePath).join("/"))) {
    return { kind: "skipped" };
  }
  let destination: { parentPath: string; fileName: string } | null;
  try {
    destination = await resolve(file);
  } catch (error) {
    return folderWasDeleted(error) ? { kind: "folder-gone" } : { kind: "write-fail" };
  }
  if (halted()) return { kind: "not-reached" };
  if (!destination) return { kind: "folder-gone" };
  const target = joinPath(destination.parentPath, destination.fileName);
  options.onImportStart?.(target, file.relativePath, index);
  const dropped = (outcome: FileOutcome): FileOutcome => {
    options.onImportDropped?.(target, file.relativePath, index);
    return outcome;
  };
  let imported: ImportedFile | null;
  try {
    imported = await options.importFile(
      options.vaultId,
      destination.parentPath,
      destination.fileName,
      file,
    );
  } catch (error) {
    if (folderWasDeleted(error)) return dropped({ kind: "folder-gone" });
    if (sourceWasGone(error)) return dropped({ kind: "source-gone" });
    const unread = options.signal?.aborted ? null : importSourceReason(error);
    if (unread) return dropped(await leftOut(unread, options));
    // A write stopped with the rest of the batch is not a failure.
    return options.signal?.aborted ? { kind: "not-reached" } : { kind: "write-fail" };
  }
  if (!imported) return dropped({ kind: "folder-gone" });
  await options.onImported?.(imported.path, file.relativePath, index);
  return { kind: "imported", file: imported };
}

/**
 * A file that could not be read for `reason` is left out, unless what the
 * batch came from no longer answers either: then the batch's source is gone.
 */
async function leftOut<T extends ImportLogicalFile>(
  reason: ImportBlockReason,
  options: ImportLogicalOptions<T>,
): Promise<FileOutcome> {
  const mayBeGone = reason === "missing" || reason === "unreadable";
  if (mayBeGone && options.sourceAnswers && !(await options.sourceAnswers())) {
    return { kind: "source-gone" };
  }
  return { kind: "left-out", reason };
}

function summarize<T extends ImportLogicalFile>(
  files: readonly T[],
  outcomes: readonly FileOutcome[],
  folders: readonly string[],
  options: ImportLogicalOptions<T>,
): ImportLogicalResult {
  const importedPaths: string[] = [];
  const foldersToExpand = new Set<string>();
  const renamedFolders = new Set<string>();
  const noteFolders = (segments: readonly string[]) => {
    segments.forEach((segment, depth) => {
      if (portableName(segment) !== segment) {
        renamedFolders.add(segments.slice(0, depth + 1).join("/"));
      }
    });
  };
  for (const folder of folders) noteFolders(importPathSegments(folder));
  const failed: ImportBlockedItem[] = [];
  let renamedFiles = 0;
  let changed = 0;
  let writeFailureName: string | null = null;
  let sourceGone = false;
  let notReached = 0;
  files.forEach((file, index) => {
    const outcome = outcomes[index];
    switch (outcome?.kind) {
      case "not-reached":
        notReached += 1;
        return;
      case "left-out":
        failed.push({ path: file.relativePath, reason: outcome.reason });
        return;
      case "write-fail":
        writeFailureName ??= file.name;
        return;
      case "source-gone":
        sourceGone = true;
        return;
      case "imported": {
        const { path } = outcome.file;
        importedPaths.push(path);
        if (outcome.file.changed) changed += 1;
        for (const folderPath of ancestorFoldersFrom(options.parentPath, path)) {
          foldersToExpand.add(folderPath);
        }
        const segments = importPathSegments(file.relativePath);
        const name = segments.pop() ?? "";
        if (portableName(name) !== name) renamedFiles += 1;
        noteFolders(segments);
        return;
      }
      default:
        return;
    }
  });
  return {
    importedPaths,
    foldersToExpand: [...foldersToExpand],
    renamed: renamedFiles + renamedFolders.size,
    changed,
    leftOut: importLeftOutList(
      files.map((file) => file.relativePath),
      failed,
    ),
    notReached: options.signal?.aborted ? notReached : 0,
    writeFailureName,
    sourceGone,
  };
}

/**
 * Ancestor folders from `baseParentPath` down to the folder holding the
 * landed `path` returned by core, so numbered folders (`/Photos_2`) expand
 * rather than the unnumbered source name.
 */
function ancestorFoldersFrom(baseParentPath: string, path: string): string[] {
  const base = baseParentPath === "/" ? "/" : baseParentPath.replace(/\/+$/u, "");
  const prefix = base === "/" ? "/" : `${base}/`;
  if (!path.startsWith(prefix)) return [base];
  const parts = path.slice(prefix.length).split("/").filter(Boolean);
  const folders = [base];
  let current = base;
  for (const part of parts.slice(0, -1)) {
    current = joinPath(current, part);
    folders.push(current);
  }
  return folders;
}

/**
 * Ask core for each folder once per batch: every later file in the same
 * folder reuses its path. A folder deleted meanwhile is not made again: core
 * refuses each file whose folder is gone, and the batch drops it.
 */
function ensureEachFolderOnce(ensureFolder: EnsureFolderFn): EnsureFolderFn {
  const known = new Map<string, string>();
  return async (vaultId, parentPath, name) => {
    const key = `${parentPath}\u0000${name}`;
    const cached = known.get(key);
    if (cached !== undefined) return cached;
    const path = await ensureFolder(vaultId, parentPath, name);
    if (path) known.set(key, path);
    return path;
  };
}
