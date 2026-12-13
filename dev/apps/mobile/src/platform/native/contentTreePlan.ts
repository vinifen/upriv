import {
  RpcError,
  VAULT_ERROR_CODES,
  filesTooLarge,
  importLeftOutList,
  importSourceReason,
  isJobStopped,
  isRootWelcomeReadmePath,
  isSkippedOnImport,
  portableName,
  type CreateVaultInput,
  type CreatedVault,
  type ImportBlockReason,
  type ImportBlockedItem,
  type ImportRoomCheck,
  type VaultListItem,
} from "@upriv/shared";

export interface ContentImportFile {
  /**
   * From inside the picked folder, or the picked file's name: the names as
   * the picker gave them. Core makes each portable as it stores it.
   */
  relativePath: string;
  uri: string;
  /** Bytes, as the picker reported them; 0 when it reported none. */
  size: number;
}

/** Folder or single file held in memory until the creating job streams it. */
export interface ContentImportTree {
  directoryUri: string;
  /** What was picked: a folder, whose children land in the vault's top folder, or one file. */
  picked: "folder" | "file";
  folderName: string;
  /** From inside the picked folder, the names as the picker gave them, parents first. */
  directories: string[];
  files: ContentImportFile[];
}

/** A document as the person finds it: from the picked item, its name first. */
function pickedPath(tree: ContentImportTree, file: ContentImportFile): string {
  return tree.picked === "file" ? file.relativePath : `${tree.folderName}/${file.relativePath}`;
}

/**
 * The folder a file of `tree` sits in, from inside the picked folder (`""`
 * its top), and its own name. A picked file's whole name is its own.
 */
function splitRelative(tree: ContentImportTree, relative: string): [string, string] {
  const slash = tree.picked === "folder" ? relative.lastIndexOf("/") : -1;
  return slash === -1 ? ["", relative] : [relative.slice(0, slash), relative.slice(slash + 1)];
}

/**
 * How a phone import that got files in ends: every file in or named
 * (`whole`), the person's stop (`stopped`), or a failure (`failed`), which
 * keeps the files and the vault's `[importing]` mark, so it reads Import not
 * finished.
 */
export type ContentImportEnd = "whole" | "stopped" | "failed";

/**
 * The calls one phone import makes. The create and every file run as the same
 * core job, so one Stop ends the import at the file in flight, or at the next
 * one when it comes between calls.
 */
export interface ContentTreeImportIo {
  /** The room on the data folder's drive, asked before the vault is made. */
  importRoom: ImportRoomCheck;
  createVault(input: CreateVaultInput, job: string): Promise<VaultListItem>;
  openSession(id: string, password: string): Promise<void>;
  /**
   * The folder `name` in the vault's folder `parentPath`, made or joined,
   * answering its path: core makes the name portable and joins a folder of
   * that name.
   */
  addDirectory(id: string, parentPath: string, name: string): Promise<string>;
  /**
   * Stream one document in as `name` in the vault's folder `parentPath`,
   * answering the path it took: core makes the name portable and takes the
   * first free one.
   */
  addFile(id: string, parentPath: string, name: string, uri: string, job: string): Promise<string>;
  /** Whether the picked folder still answers: its grant holds and its volume is there. */
  folderAnswers(directoryUri: string): Promise<boolean>;
  /**
   * The new vault `id` is made and its files go in (`on`), until the import
   * ends: its row reads Importing…, as a core import's step makes it read.
   */
  filling(id: string, on: boolean): void;
  /** Seal and close the filled vault, as `end` says. */
  close(id: string, end: ContentImportEnd): Promise<void>;
  /** Delete the new vault. */
  abort(id: string): Promise<void>;
}

/**
 * Path of one child inside the picked folder, with the folder name removed.
 * `null` when the entry is not strictly inside that folder.
 */
export function relativeUnderPickedFolder(relative: string, folderName: string): string | null {
  const prefix = `${folderName}/`;
  if (!relative.startsWith(prefix)) return null;
  const rest = relative.slice(prefix.length);
  if (!rest || rest.split("/").some((part) => part === "" || part === "." || part === "..")) {
    return null;
  }
  return rest;
}

function byDirectoryDepth(a: string, b: string): number {
  const depth = a.split("/").length - b.split("/").length;
  if (depth !== 0) return depth;
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * Children of the picked folder, in the vault's top folder. The folder name is
 * not a prefix. Every name stays as the picker gave it: core makes each portable
 * as it stores it, and gives a name taken the first free number. What every
 * import skips (`isSkippedOnImport`) is left out.
 */
export function contentTreeFromFolderPick(picked: {
  files: { relativePath: string; uri: string; size: number }[];
  directories?: string[];
  folderName?: string;
  releaseSafTree?: string;
}): ContentImportTree {
  const directoryUri = picked.releaseSafTree?.trim() ?? "";
  if (!directoryUri) throw new Error("import folder is unavailable");
  const folderName = picked.folderName || "folder";
  const directories: string[] = [];
  for (const directory of picked.directories ?? []) {
    const relative = relativeUnderPickedFolder(directory, folderName);
    if (!relative) throw new Error("import folder entry is outside the chosen folder");
    if (!isSkippedOnImport(relative)) directories.push(relative);
  }
  directories.sort(byDirectoryDepth);
  const files: ContentImportFile[] = [];
  for (const file of picked.files) {
    const relative = relativeUnderPickedFolder(file.relativePath, folderName);
    if (!relative) throw new Error("import folder entry is outside the chosen folder");
    if (!file.uri.trim()) throw new Error("import folder entry is unavailable");
    if (!isSkippedOnImport(relative)) {
      files.push({ relativePath: relative, uri: file.uri, size: file.size });
    }
  }
  return { directoryUri, picked: "folder", folderName, directories, files };
}

/** One document. `path` is the wizard key; `uri` is what Android can open. */
export function contentTreeFromPickedFile(picked: {
  path: string;
  uri: string;
  fileName: string;
  size: number;
}): ContentImportTree {
  const directoryUri = picked.path.trim();
  const uri = picked.uri.trim();
  const name = picked.fileName;
  if (!directoryUri || !uri || !name.trim()) throw new Error("import file is unavailable");
  const files = [{ relativePath: name, uri, size: picked.size }];
  return { directoryUri, picked: "file", folderName: name, directories: [], files };
}

type ContentTreeSlot = {
  /** Listing the wizard is showing. `null` after that pick was cancelled or handed to a job. */
  wizard: ContentImportTree | null;
  jobs: Set<ContentImportTree>;
};

/** Listings. The permission stays while the wizard or a creating job still needs it. */
export function createContentTreeRegistry() {
  const entries = new Map<string, ContentTreeSlot>();

  const dropIfIdle = (key: string, slot: ContentTreeSlot): boolean => {
    if (slot.wizard || slot.jobs.size > 0) return false;
    entries.delete(key);
    return true;
  };

  return {
    remember(tree: ContentImportTree): void {
      const current = entries.get(tree.directoryUri);
      if (current) {
        current.wizard = tree;
        return;
      }
      entries.set(tree.directoryUri, { wizard: tree, jobs: new Set() });
    },
    has(path: string): boolean {
      const slot = entries.get(path.trim());
      return Boolean(slot && (slot.wizard || slot.jobs.size > 0));
    },
    /** Hand the current listing to one creating job and clear the wizard's claim. */
    takeForJob(path: string): ContentImportTree | undefined {
      const key = path.trim();
      const slot = entries.get(key);
      if (!slot?.wizard) return undefined;
      const tree = slot.wizard;
      slot.jobs.add(tree);
      slot.wizard = null;
      return tree;
    },
    /** `true` when the folder permission can be dropped. */
    releaseWizard(path: string): boolean {
      const key = path.trim();
      const slot = entries.get(key);
      if (!slot?.wizard) return false;
      slot.wizard = null;
      return dropIfIdle(key, slot);
    },
    releaseJob(tree: ContentImportTree): boolean {
      const key = tree.directoryUri.trim();
      const slot = entries.get(key);
      if (!slot?.jobs.delete(tree)) return false;
      return dropIfIdle(key, slot);
    },
  };
}

/**
 * Create the vault, stream the folder in, then close it, as the job `job`,
 * by the import rule every import of files and folders follows:
 *
 * - The room on the data folder's drive is asked before the vault is made: a
 *   document larger than it can hold is left out, and files that do not fit
 *   refuse the import (`import_space_short`). The walk reads no size of a
 *   picked folder's documents, so its check counts what it knows.
 * - A document that cannot be read is left out and the import goes on. Once
 *   the rest is in, each is tried once more, then named in the end list.
 *   Nothing is opened ahead, since opening a cloud document may download it.
 *   The person's stop names the documents already left out and does not try
 *   them again; the documents it kept out are counted (`notReached`), never
 *   named.
 * - The picked folder no longer answering ends the import
 *   (`import_source_gone`), as a failure of the vault does.
 * - Once files got in, nothing deletes the vault: the person's stop closes it
 *   with them (`stopped`), and a failure keeps them as Import not finished.
 *   With no file in, the person's stop deletes the new vault and the answer
 *   is `removed`; a failure deletes it and rejects.
 *
 * The welcome note is sealed at create, so it is dropped up front when the
 * picked tree already has a root `README.md` file or folder once its name is
 * made portable (same rule as core). The answer counts the folders and the
 * files that got in whose own name core made portable (`renamed`).
 */
export async function importContentTree(
  input: CreateVaultInput,
  tree: ContentImportTree,
  io: ContentTreeImportIo,
  job: string,
): Promise<CreatedVault> {
  const tooLarge = await filesTooLarge(tree.files, (file) => file.size, io.importRoom);
  const files = tree.files.filter((file) => !tooLarge.includes(file));
  // A nested path's separator turns into `_`, so only a top name can match.
  const isOwnReadme = (relative: string) => isRootWelcomeReadmePath(portableName(relative));
  const hasOwnReadme =
    tree.files.some((file) => isOwnReadme(file.relativePath)) || tree.directories.some(isOwnReadme);
  const created = await io.createVault(
    {
      password: input.password,
      kdf: input.kdf,
      settings: input.settings,
      welcome: hasOwnReadme ? undefined : input.welcome,
    },
    job,
  );
  // The vault is made, and its files go in until the import ends.
  io.filling(created.id, true);
  try {
    const progress: StreamProgress = { filesIn: 0, renamed: 0 };
    const names = (lost: readonly ImportBlockedItem[]) =>
      importLeftOutList(
        tree.files.map((file) => pickedPath(tree, file)),
        [
          ...lost,
          ...tooLarge.map((file) => ({
            path: pickedPath(tree, file),
            reason: "too_large" as const,
          })),
        ],
      );
    let streamed: Streamed;
    try {
      await io.openSession(created.id, input.password);
      const folderOf = vaultFolders(created.id, io, progress);
      for (const directory of tree.directories) {
        await folderOf(directory);
      }
      streamed = await streamFiles(tree, files, created.id, io, job, progress, folderOf);
    } catch (error) {
      if (progress.filesIn === 0) {
        await io.abort(created.id);
        // A stop before any file got in removes the vault and still names
        // what the copy had already failed to read. A failure rejects.
        if (isJobStopped(error)) {
          return {
            vault: null,
            leftOut: 0,
            renamed: 0,
            unreadable: names([]),
            notReached: files.length,
            stopped: true,
            removed: true,
          };
        }
        throw error;
      }
      // Out of reach of the delete: core seals what got in, or leaves the vault
      // in recovery when that fails, and never deletes it.
      await closeFailed(io, created.id);
      throw error;
    }
    const unreadable = names(streamed.lost);
    // The documents the stop kept out: neither in nor named.
    const notReached = streamed.stopped
      ? Math.max(0, files.length - progress.filesIn - streamed.lost.length)
      : 0;
    if (streamed.stopped && progress.filesIn === 0) {
      await io.abort(created.id);
      return {
        vault: null,
        leftOut: 0,
        renamed: 0,
        unreadable,
        notReached,
        stopped: true,
        removed: true,
      };
    }
    const end = streamed.stopped ? "stopped" : "whole";
    try {
      await io.close(created.id, end);
    } catch (error) {
      // A finished import whose seal fails is tried once more, which keeps
      // the files as Import not finished or lets the session go. A stop's
      // close that fails leaves the session as that close left it.
      if (end === "whole") await closeFailed(io, created.id);
      throw error;
    }
    return {
      vault: created,
      leftOut: 0,
      renamed: progress.renamed,
      unreadable,
      notReached,
      stopped: streamed.stopped,
      removed: false,
    };
  } finally {
    io.filling(created.id, false);
  }
}

/**
 * The files that got in so far, which an import that ends early asks after,
 * and the folders and files that got in whose own name core made portable.
 */
interface StreamProgress {
  filesIn: number;
  renamed: number;
}

/**
 * The vault's folder for a folder from inside the picked one (`""` its top),
 * made or joined in core with each folder above it, once each.
 */
function vaultFolders(
  id: string,
  io: ContentTreeImportIo,
  progress: StreamProgress,
): (relative: string) => Promise<string> {
  const made = new Map<string, string>([["", "/"]]);
  const folderOf = async (relative: string): Promise<string> => {
    const known = made.get(relative);
    if (known !== undefined) return known;
    const slash = relative.lastIndexOf("/");
    const parent = await folderOf(slash === -1 ? "" : relative.slice(0, slash));
    const name = relative.slice(slash + 1);
    const path = await io.addDirectory(id, parent, name);
    made.set(relative, path);
    if (portableName(name) !== name) progress.renamed += 1;
    return path;
  };
  return folderOf;
}

/** Close a failed import's vault with what got in; a close that fails too leaves it to core. */
async function closeFailed(io: ContentTreeImportIo, id: string): Promise<void> {
  await io.close(id, "failed").catch(() => undefined);
}

/** Files a copy left out, and whether the person stopped it. */
interface Streamed {
  lost: ImportBlockedItem[];
  stopped: boolean;
}

/**
 * Stream `files` of `tree` into the open vault `id`, then each one that could
 * not be read once more. The answer names the ones that failed twice. The
 * person's stop names the documents already left out, with the first reason
 * for one whose second try was cut, and does not try the rest. A failure of
 * the vault, or the picked folder no longer answering, throws, with
 * `progress` saying how many files got in. `folderOf` names the vault's
 * folder each file goes in.
 */
async function streamFiles(
  tree: ContentImportTree,
  files: readonly ContentImportFile[],
  id: string,
  io: ContentTreeImportIo,
  job: string,
  progress: StreamProgress,
  folderOf: (relative: string) => Promise<string>,
): Promise<Streamed> {
  const attempt = async (file: ContentImportFile): Promise<ImportBlockReason | null> => {
    const [folder, name] = splitRelative(tree, file.relativePath);
    const parent = await folderOf(folder);
    try {
      await io.addFile(id, parent, name, file.uri, job);
      progress.filesIn += 1;
      if (portableName(name) !== name) progress.renamed += 1;
      return null;
    } catch (error) {
      const reason = importSourceReason(error);
      if (!reason) throw error;
      const mayBeGone = reason === "missing" || reason === "unreadable";
      if (mayBeGone && tree.picked === "folder" && !(await io.folderAnswers(tree.directoryUri))) {
        throw new RpcError(
          VAULT_ERROR_CODES.IMPORT_SOURCE_GONE,
          "the picked folder no longer answers",
        );
      }
      return reason;
    }
  };
  const failed: { file: ContentImportFile; reason: ImportBlockReason }[] = [];
  for (const file of files) {
    try {
      const reason = await attempt(file);
      if (reason) failed.push({ file, reason });
    } catch (error) {
      if (!isJobStopped(error)) throw error;
      return {
        lost: failed.map((item) => ({ path: pickedPath(tree, item.file), reason: item.reason })),
        stopped: true,
      };
    }
  }
  // Once the rest is in, each document left out is tried once more.
  const lost: ImportBlockedItem[] = [];
  for (let index = 0; index < failed.length; index += 1) {
    const item = failed[index];
    if (!item) continue;
    try {
      const reason = await attempt(item.file);
      if (reason) lost.push({ path: pickedPath(tree, item.file), reason });
    } catch (error) {
      if (!isJobStopped(error)) throw error;
      lost.push({ path: pickedPath(tree, item.file), reason: item.reason });
      for (const rest of failed.slice(index + 1)) {
        lost.push({ path: pickedPath(tree, rest.file), reason: rest.reason });
      }
      return { lost, stopped: true };
    }
  }
  return { lost, stopped: false };
}
