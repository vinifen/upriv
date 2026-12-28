import {
  addChild,
  collectFilePaths,
  fileBaseName,
  findNode,
  firstFreeName,
  getParentPath,
  imageDataUrlFromBase64,
  isMediaLanguage,
  isTextLanguage,
  isUprivName,
  joinPath,
  moveNode,
  removeContentPaths,
  removeNodes,
  remapContentPaths,
  renameNode,
  siblingNames,
  type FileTreeNode,
  type FolderListings,
  type PathKinds,
  type ProblemFileEntry,
  type TreeSearchResult,
  type VaultFileContent,
  type VaultFileLanguage,
  uniqueFolderName,
  uniqueName,
  acceptedLogicalFileName,
  portableName,
  vaultFileLanguageFromPath as languageFromPath,
} from "../domain/file-tree";
import {
  isInternalVaultFileName,
  isInternalVaultPath,
  omitInternalVaultNodes,
  UPRIV_WORKSPACE_PATH,
} from "../domain/file-manager/workspaceSnapshot";
import { RpcError } from "../domain/core-rpc/errors";
import { CLIPBOARD_UNAVAILABLE } from "../domain/file-manager/vaultClipboard";
import { VAULT_ERROR_CODES } from "../domain/vault/errors/codes";
import type { ImportedFile } from "../domain/vault-create/importBlocked";
import { getMockFileContent, getMockVaultFileTree } from "./fileTree";
import type {
  VaultBinaryByteSource,
  VaultFileSystemService,
} from "../services/filesystem/VaultFileSystemService";

interface VaultFileSession {
  tree: FileTreeNode;
  contents: Record<string, string>;
  languages: Record<string, VaultFileLanguage>;
  revision: number;
}

const sessions = new Map<string, VaultFileSession>();

/**
 * Expo Go only. Survives `resetVaultFileSession` inside this process.
 * The live file manager stores this snapshot as a logical file in `store/`.
 */
const durableWorkspaceSnapshots = new Map<string, string>();

function loadInitialContents(vaultId: string, tree: FileTreeNode): VaultFileSession {
  const contents: Record<string, string> = {};
  const languages: Record<string, VaultFileLanguage> = {};
  for (const path of collectFilePaths(tree)) {
    const file = getMockFileContent(vaultId, path);
    if (file) {
      contents[path] = file.content;
      languages[path] = file.language;
    }
  }
  const durable = durableWorkspaceSnapshots.get(vaultId);
  if (durable !== undefined) {
    contents[UPRIV_WORKSPACE_PATH] = durable;
    languages[UPRIV_WORKSPACE_PATH] = "text";
  }
  return { tree, contents, languages, revision: 0 };
}

function ensureSession(vaultId: string): VaultFileSession {
  let session = sessions.get(vaultId);
  if (!session) {
    const tree = getMockVaultFileTree(vaultId);
    session = loadInitialContents(vaultId, tree);
    sessions.set(vaultId, session);
  }
  return session;
}

function bump(session: VaultFileSession): number {
  session.revision += 1;
  return session.revision;
}

function rememberWorkspaceSnapshot(vaultId: string, session: VaultFileSession): void {
  const raw = session.contents[UPRIV_WORKSPACE_PATH];
  if (typeof raw === "string") {
    durableWorkspaceSnapshots.set(vaultId, raw);
  }
}

/** Test helper — start `vaultId` from this tree, with no file contents. */
export function seedVaultFileTree(vaultId: string, tree: FileTreeNode): void {
  sessions.set(vaultId, { tree, contents: {}, languages: {}, revision: 0 });
}

export function resetVaultFileSession(vaultId: string): void {
  const session = sessions.get(vaultId);
  if (session) rememberWorkspaceSnapshot(vaultId, session);
  sessions.delete(vaultId);
}

/** Test helper — clear durable FM snapshots too. */
export function resetVaultWorkspaceSnapshots(vaultId?: string): void {
  if (vaultId) durableWorkspaceSnapshots.delete(vaultId);
  else durableWorkspaceSnapshots.clear();
}

/** After mock `vault_rename` changes the folder id — keep FM layout in this process. */
export function remapVaultWorkspaceSnapshot(fromId: string, toId: string): void {
  if (!fromId || fromId === toId) return;

  const session = sessions.get(fromId);
  if (session) {
    rememberWorkspaceSnapshot(fromId, session);
    sessions.set(toId, session);
    sessions.delete(fromId);
  }

  const raw = durableWorkspaceSnapshots.get(fromId);
  if (raw !== undefined) {
    durableWorkspaceSnapshots.set(toId, raw);
    durableWorkspaceSnapshots.delete(fromId);
  }
}

export function getVaultTreeRevision(vaultId: string): number {
  return ensureSession(vaultId).revision;
}

export function getVaultFileTree(vaultId: string): FileTreeNode {
  return omitInternalVaultNodes(ensureSession(vaultId).tree);
}

function siblingOrder(a: FileTreeNode, b: FileTreeNode): number {
  if (a.type !== b.type) return a.type === "folder" ? -1 : 1;
  const byCase = a.name.toLowerCase().localeCompare(b.name.toLowerCase());
  return byCase !== 0 ? byCase : a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/** A listing's child: a folder stays not loaded, unless it holds nothing. */
function shallow(node: FileTreeNode): FileTreeNode {
  const { children, ...rest } = node;
  return node.type === "folder" && children?.length === 0 ? { ...rest, children: [] } : rest;
}

/** `vault_fs_list` over the in-memory tree: each folder's direct children, none loaded below. */
export function listVaultFolders(vaultId: string, paths: readonly string[]): FolderListings {
  const session = ensureSession(vaultId);
  const tree = getVaultFileTree(vaultId);
  return {
    revision: session.revision,
    problems: listVaultProblems(vaultId).length,
    folders: paths.map((path) => {
      const node = findNode(tree, path);
      const name = path === "/" ? tree.name : fileBaseName(path);
      return node?.type === "folder"
        ? { path, name, children: [...(node.children ?? [])].sort(siblingOrder).map(shallow) }
        : { path, name, children: null };
    }),
  };
}

/** `vault_fs_search` over the in-memory tree, by the rule of `tree-search-cases.json`. */
export function searchVaultTree(vaultId: string, query: string): TreeSearchResult {
  const session = ensureSession(vaultId);
  const tree = getVaultFileTree(vaultId);
  const needle = query.trim().toLowerCase();
  const walk = (folder: FileTreeNode): FileTreeNode[] =>
    [...(folder.children ?? [])].sort(siblingOrder).flatMap((child) => {
      const under = child.type === "folder" ? walk(child) : [];
      if (under.length === 0 && !child.name.toLowerCase().includes(needle)) return [];
      return [child.type === "folder" ? { ...shallow(child), children: under } : shallow(child)];
    });
  return {
    revision: session.revision,
    tree: { name: tree.name, type: "folder", children: needle ? walk(tree) : [] },
    truncated: false,
  };
}

/** `vault_fs_problems` over the in-memory tree. */
export function listVaultProblems(vaultId: string): ProblemFileEntry[] {
  const files: ProblemFileEntry[] = [];
  const walk = (folder: FileTreeNode, folderPath: string) => {
    for (const child of [...(folder.children ?? [])].sort(siblingOrder)) {
      const path = joinPath(folderPath, child.name);
      if (child.type === "folder") walk(child, path);
      else if (child.problem) files.push({ path, problem: child.problem });
    }
  };
  walk(getVaultFileTree(vaultId), "/");
  return files;
}

/** `vault_fs_stat` over the in-memory tree. */
export function statVaultPaths(vaultId: string, paths: readonly string[]): PathKinds {
  const tree = getVaultFileTree(vaultId);
  return new Map(paths.map((path) => [path, findNode(tree, path)?.type ?? null]));
}

export function getVaultFileContent(vaultId: string, path: string): VaultFileContent | null {
  if (isInternalVaultPath(path)) {
    const session = ensureSession(vaultId);
    const fromSession = session.contents[path];
    if (typeof fromSession === "string") {
      return { content: fromSession, language: "text" };
    }
    const durable = durableWorkspaceSnapshots.get(vaultId);
    if (typeof durable === "string") {
      return { content: durable, language: "text" };
    }
    return null;
  }

  const session = ensureSession(vaultId);
  if (!(path in session.contents)) {
    const initial = getMockFileContent(vaultId, path);
    if (!initial) return null;
    return initial;
  }
  return {
    content: session.contents[path] ?? "",
    language: session.languages[path] ?? languageFromPath(path),
  };
}

export function isVaultFileEditable(vaultId: string, path: string): boolean {
  if (isInternalVaultPath(path)) return false;
  const file = getVaultFileContent(vaultId, path);
  if (!file) return false;
  return isTextLanguage(file.language);
}

export function isVaultFileViewable(vaultId: string, path: string): boolean {
  if (isInternalVaultPath(path)) return false;
  const file = getVaultFileContent(vaultId, path);
  if (!file) return false;
  return file.language !== "binary";
}

export function isVaultFileImage(vaultId: string, path: string): boolean {
  if (isInternalVaultPath(path)) return false;
  const file = getVaultFileContent(vaultId, path);
  return file?.language === "image";
}

function vaultFileReadsByRange(vaultId: string, path: string): boolean {
  if (isInternalVaultPath(path)) return false;
  const language = getVaultFileContent(vaultId, path)?.language;
  return language === "pdf" || (language !== undefined && isMediaLanguage(language));
}

/** A mock file's bytes: its text as UTF-8. A mock keeps no bytes of a PDF or a binary file. */
function mockFileBytes(vaultId: string, path: string): Uint8Array {
  return new TextEncoder().encode(getVaultFileContent(vaultId, path)?.content ?? "");
}

export function setVaultFileContent(vaultId: string, path: string, content: string): number {
  const session = ensureSession(vaultId);
  session.contents[path] = content;
  session.languages[path] ??= languageFromPath(path);
  if (isInternalVaultPath(path)) {
    durableWorkspaceSnapshots.set(vaultId, content);
    /* Internal snapshot writes do not need a tree node or explorer revision bump. */
    return session.revision;
  }
  return bump(session);
}

function acceptedSessionName(raw: string): string | null {
  const name = acceptedLogicalFileName(raw);
  if (!name || isInternalVaultFileName(name)) return null;
  return name;
}

/** A new empty file, its name made portable, as core's `fs_create_file`. */
export function createVaultFile(vaultId: string, parentPath: string, baseName: string): string {
  const session = ensureSession(vaultId);
  const names = siblingNames(session.tree, parentPath);
  const name = uniqueName(names, portableName(baseName), parentPath);
  session.tree = addChild(session.tree, parentPath, { name, type: "file" });
  const path = joinPath(parentPath, name);
  session.contents[path] = "";
  session.languages[path] = languageFromPath(path);
  bump(session);
  return path;
}

export function importVaultFile(
  vaultId: string,
  parentPath: string,
  fileName: string,
  content: string,
): string | null {
  const session = ensureSession(vaultId);
  if (findNode(session.tree, parentPath)?.type !== "folder") return null;

  const names = siblingNames(session.tree, parentPath);
  const name = uniqueName(names, portableName(fileName), parentPath);
  session.tree = addChild(session.tree, parentPath, { name, type: "file" });
  const path = joinPath(parentPath, name);
  session.contents[path] = content;
  session.languages[path] = languageFromPath(name);
  bump(session);
  return path;
}

const MOCK_IMPORT_CHUNK = 4 * 1024 * 1024;

function concatMockBytes(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function mockBytesToB64(bytes: Uint8Array): string {
  const chunk = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...Array.from(bytes.subarray(i, i + chunk)));
  }
  return btoa(binary);
}

async function bytesFromMockSource(source: VaultBinaryByteSource): Promise<Uint8Array> {
  if (source.size === 0) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  if (source.size > 0) {
    let offset = 0;
    while (offset < source.size) {
      const end = Math.min(offset + MOCK_IMPORT_CHUNK, source.size);
      chunks.push(await source.slice(offset, end));
      offset = end;
    }
    return concatMockBytes(chunks);
  }
  let offset = 0;
  for (;;) {
    const piece = await source.slice(offset, offset + MOCK_IMPORT_CHUNK);
    if (piece.byteLength === 0) break;
    chunks.push(piece);
    offset += piece.byteLength;
    if (piece.byteLength < MOCK_IMPORT_CHUNK) break;
  }
  return concatMockBytes(chunks);
}

function contentFromMockBytes(fileName: string, bytes: Uint8Array): string {
  const language = languageFromPath(fileName);
  if (language === "binary" || language === "pdf" || isMediaLanguage(language)) return "";
  if (language === "image") return imageDataUrlFromBase64(mockBytesToB64(bytes), fileName);
  return new TextDecoder().decode(bytes);
}

export async function importVaultFileFromBytes(
  vaultId: string,
  parentPath: string,
  fileName: string,
  source: VaultBinaryByteSource,
): Promise<string | null> {
  const bytes = await bytesFromMockSource(source);
  return importVaultFile(vaultId, parentPath, fileName, contentFromMockBytes(fileName, bytes));
}

/** A new folder, its name made portable, as core's `fs_create_folder`. */
export function createVaultFolder(vaultId: string, parentPath: string, baseName: string): string {
  const session = ensureSession(vaultId);
  const names = siblingNames(session.tree, parentPath);
  const name = uniqueFolderName(names, portableName(baseName), parentPath);
  session.tree = addChild(session.tree, parentPath, { name, type: "folder", children: [] });
  bump(session);
  return joinPath(parentPath, name);
}

/**
 * The folder `folderName` made portable in `parentPath`, made when it is not
 * there, as core's `fs_ensure_folder`: it joins a folder of its name, and
 * takes a number when a file or Upriv holds that name.
 */
export function ensureVaultFolder(
  vaultId: string,
  parentPath: string,
  folderName: string,
): string | null {
  const session = ensureSession(vaultId);
  const parent = findNode(session.tree, parentPath);
  if (parent?.type !== "folder") return null;

  const name = firstFreeName(
    portableName(folderName),
    true,
    (candidate) =>
      isUprivName(joinPath(parentPath, candidate)) ||
      (parent.children ?? []).some((child) => child.type === "file" && child.name === candidate),
  );
  const existing = parent.children?.find((child) => child.type === "folder" && child.name === name);
  if (existing) return joinPath(parentPath, name);

  session.tree = addChild(session.tree, parentPath, {
    name,
    type: "folder",
    children: [],
  });
  bump(session);
  return joinPath(parentPath, name);
}

export function renameVaultPath(vaultId: string, path: string, newName: string): string | null {
  const name = acceptedSessionName(newName);
  if (path === "/" || !name || isInternalVaultPath(path)) {
    return null;
  }
  const session = ensureSession(vaultId);
  const parentPath = getParentPath(path);
  const names = siblingNames(session.tree, parentPath).filter((n) => n !== fileBaseName(path));
  if (names.includes(name)) return null;

  const newPath = joinPath(parentPath, name);
  session.tree = renameNode(session.tree, path, name);
  session.contents = remapContentPaths(session.contents, path, newPath);
  const nextLanguages: Record<string, VaultFileLanguage> = {};
  for (const [p, lang] of Object.entries(session.languages)) {
    if (p === path) nextLanguages[newPath] = lang;
    else if (p.startsWith(`${path}/`)) nextLanguages[`${newPath}${p.slice(path.length)}`] = lang;
    else nextLanguages[p] = lang;
  }
  session.languages = nextLanguages;
  bump(session);
  return newPath;
}

export function deleteVaultPath(vaultId: string, path: string): boolean {
  if (path === "/" || isInternalVaultPath(path)) return false;
  const session = ensureSession(vaultId);
  session.tree = removeNodes(session.tree, [path]);
  session.contents = removeContentPaths(session.contents, path);
  session.languages = removeContentPaths(session.languages, path) as Record<
    string,
    VaultFileLanguage
  >;
  bump(session);
  return true;
}

export function moveVaultPath(
  vaultId: string,
  fromPath: string,
  toFolderPath: string,
): string | null {
  if (
    fromPath === "/" ||
    fromPath === toFolderPath ||
    isInternalVaultPath(fromPath) ||
    isInternalVaultFileName(fileBaseName(fromPath))
  ) {
    return null;
  }
  const session = ensureSession(vaultId);
  const node = findNode(session.tree, fromPath);
  if (!node) return null;

  const newPath = joinPath(toFolderPath, node.name);
  if (findNode(session.tree, toFolderPath)?.type !== "folder") return null;
  if (getParentPath(fromPath) === toFolderPath) return fromPath;

  const targetNames = siblingNames(session.tree, toFolderPath);
  if (targetNames.includes(node.name)) return null;

  session.tree = moveNode(session.tree, fromPath, toFolderPath);
  session.contents = remapContentPaths(session.contents, fromPath, newPath);
  const nextLanguages: Record<string, VaultFileLanguage> = {};
  for (const [p, lang] of Object.entries(session.languages)) {
    if (p === fromPath) nextLanguages[newPath] = lang;
    else if (p.startsWith(`${fromPath}/`))
      nextLanguages[`${newPath}${p.slice(fromPath.length)}`] = lang;
    else nextLanguages[p] = lang;
  }
  session.languages = nextLanguages;
  bump(session);
  return newPath;
}

/** Nothing writes to a file while the in-memory vault takes it. */
function importedFile(path: string | null): ImportedFile | null {
  return path === null ? null : { path, changed: false };
}

/** Browser / test adapter wrapping the in-memory session helpers. */
export function createAsyncVaultFileSystemService(): VaultFileSystemService {
  return {
    resetSession: resetVaultFileSession,
    getTreeRevision: async (vaultId) => getVaultTreeRevision(vaultId),
    listFolders: async (vaultId, paths) => listVaultFolders(vaultId, paths),
    searchTree: async (vaultId, query) => searchVaultTree(vaultId, query),
    listProblems: async (vaultId) => listVaultProblems(vaultId),
    statPaths: async (vaultId, paths) => statVaultPaths(vaultId, paths),
    getFileContent: async (vaultId, path) => getVaultFileContent(vaultId, path),
    isFileEditable: isVaultFileEditable,
    isFileViewable: isVaultFileViewable,
    isFileImage: isVaultFileImage,
    readsByRange: vaultFileReadsByRange,
    readRange: async (vaultId, path, offset, length) =>
      mockFileBytes(vaultId, path).slice(offset, offset + length),
    setFileContent: async (vaultId, path, content) => setVaultFileContent(vaultId, path, content),
    createFile: async (vaultId, parentPath, baseName) =>
      createVaultFile(vaultId, parentPath, baseName),
    importFileFromBytes: async (vaultId, parentPath, fileName, source) =>
      importedFile(await importVaultFileFromBytes(vaultId, parentPath, fileName, source)),
    importFileFromOsPath: async (vaultId, parentPath, fileName) =>
      importedFile(importVaultFile(vaultId, parentPath, fileName, "")),
    // The in-memory vault has room for anything.
    importRoom: async () => null,
    createFolder: async (vaultId, parentPath, baseName) =>
      createVaultFolder(vaultId, parentPath, baseName),
    ensureFolder: async (vaultId, parentPath, folderName) =>
      ensureVaultFolder(vaultId, parentPath, folderName),
    renamePath: async (vaultId, path, newName) => renameVaultPath(vaultId, path, newName),
    deletePaths: async (vaultId, paths) =>
      paths.map((path) => deleteVaultPath(vaultId, path)).some(Boolean) ? "deleted" : "failed",
    // The in-memory vault moves in order and stops at the first item that cannot go.
    movePaths: async (vaultId, fromPaths, toFolderPath) =>
      fromPaths.map((from) => {
        const to = moveVaultPath(vaultId, from, toFolderPath);
        if (to === null) {
          throw new RpcError(VAULT_ERROR_CODES.PATH_EXISTS, `cannot move ${from}`);
        }
        return { from, to };
      }),
    osPath: async () => {
      throw new RpcError(
        VAULT_ERROR_CODES.MOUNT_FAILED,
        "OS mount is not available in the in-memory file manager",
      );
    },
    sendToFolder: async () => 0,
    removeFromFolder: async () => ({ removed: 0, kept: 0 }),
    syncPlainFolder: async () => undefined,
    // A mock vault never finds unclaimed data.
    getUnclaimed: async () => [],
    putBackUnclaimed: async (_vaultId: string, names: string[]) => {
      throw new RpcError(
        VAULT_ERROR_CODES.UNCLAIMED_NOT_FOUND,
        `not unclaimed: ${names.join(", ")}`,
      );
    },
    deleteUnclaimed: async () => ({ revision: 0, stopped: false }),
    // The in-memory file manager has no core behind it: a copy goes the plain way.
    copyText: async () => {
      throw new RpcError(
        CLIPBOARD_UNAVAILABLE,
        "the in-memory file manager has no sensitive clipboard",
      );
    },
    previewFits: async (vaultId, path) => ({
      fits: true,
      size: mockFileBytes(vaultId, path).byteLength,
      stamp: `mock:${getVaultTreeRevision(vaultId)}`,
    }),
    languageFromPath: (path: string) => languageFromPath(path),
  };
}
