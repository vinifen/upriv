import {
  isJobStopped,
  isRpcError,
  imageDataUrlFromBase64,
  isInternalVaultPath,
  isMediaLanguage,
  isTextLanguage,
  parseFolderListings,
  parsePathKinds,
  parseProblemFiles,
  parseTreeSearchResult,
  parseUnclaimedItems,
  parsePreviewFit,
  vaultFileLanguageFromPath,
  VAULT_ERROR_CODES,
  type OsFolderAnswer,
  type ImportRoomRequest,
  type MovedPath,
  type PreviewFit,
  type PreviewKind,
  type VaultFileContent,
  type VaultFileLanguage,
} from "../../domain";
import type {
  FolderRemoval,
  FsDeleted,
  VaultBinaryByteSource,
  VaultFileSystemService,
} from "./VaultFileSystemService";

/** Keep in sync with `upriv-core` `VAULT_FS_MAX_INLINE_BYTES` (per-chunk RPC cap). */
export const VAULT_FS_INLINE_CHUNK_BYTES = 4 * 1024 * 1024;
/** Editor preview stops here. Larger files stay on the ranged-read path and are not opened. */
export const VAULT_FS_PREVIEW_MAX_BYTES = 8 * 1024 * 1024;
/** A whole number of 3-byte groups, so the base64 of consecutive reads joins into one. */
const VAULT_FS_JOINABLE_CHUNK_BYTES =
  VAULT_FS_INLINE_CHUNK_BYTES - (VAULT_FS_INLINE_CHUNK_BYTES % 3);

export class FilePreviewTooLargeError extends Error {
  constructor() {
    super("preview_too_large");
    this.name = "FilePreviewTooLargeError";
  }
}

export interface LiveVaultFileSystemRpc {
  list(id: string, paths: readonly string[]): Promise<unknown>;
  search(id: string, query: string): Promise<unknown>;
  problems(id: string): Promise<unknown>;
  stat(id: string, paths: readonly string[]): Promise<unknown>;
  revision(id: string): Promise<number>;
  /** The raw `vault_fs_preview_fits` answer. */
  previewFits(id: string, path: string, kind: PreviewKind): Promise<unknown>;
  read(id: string, path: string): Promise<{ contentB64: string }>;
  readRange(id: string, path: string, offset: number, len: number): Promise<{ contentB64: string }>;
  write(id: string, path: string, contentB64: string): Promise<number>;
  writeRange(id: string, path: string, offset: number, contentB64: string): Promise<number>;
  importOsFile(
    id: string,
    parentPath: string,
    name: string,
    osPath: string,
    sourceFolder: string,
    job: string,
  ): Promise<{ path: string; revision: number }>;
  importRoom(request: ImportRoomRequest): Promise<number | null>;
  truncate(id: string, path: string, size: number): Promise<number>;
  createFile(
    id: string,
    parentPath: string,
    name: string,
  ): Promise<{ path: string; revision: number }>;
  createFolder(
    id: string,
    parentPath: string,
    name: string,
  ): Promise<{ path: string; revision: number }>;
  ensureFolder(
    id: string,
    parentPath: string,
    name: string,
  ): Promise<{ path: string; revision: number }>;
  /** `job` names the file manager's delete, so its Stop reaches it; a discard names none. */
  delete(id: string, paths: readonly string[], job?: string): Promise<FsDeleted>;
  rename(id: string, path: string, newName: string): Promise<{ path: string; revision: number }>;
  move(
    id: string,
    fromPaths: readonly string[],
    toFolderPath: string,
  ): Promise<{ moved: MovedPath[]; revision: number }>;
  /** Where `path` is in the OS (`vault_fs_os_path`). */
  osPath(id: string, path: string): Promise<OsFolderAnswer>;
  plainSend(id: string, paths: string[]): Promise<{ files: number }>;
  plainUnsend(id: string, paths: string[]): Promise<FolderRemoval>;
  plainSync(id: string): Promise<void>;
  /** The raw `vault_fs_unclaimed_list` answer. */
  unclaimedList(id: string): Promise<unknown>;
  unclaimedPutBack(id: string, names: string[]): Promise<{ paths: string[]; revision: number }>;
  unclaimedDelete(id: string, names: string[], job: string): Promise<FsDeleted>;
  /** `vault_fs_clipboard_write`. */
  clipboardWrite(id: string, text: string): Promise<void>;
}

function b64ToBytes(b64: string): Uint8Array {
  // Electron decodes directly into owned bytes. Hermes may only provide atob.
  const arrays = Uint8Array as Uint8ArrayConstructor & { fromBase64?(input: string): Uint8Array };
  if (arrays.fromBase64) return arrays.fromBase64(b64);
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function bytesToB64(bytes: Uint8Array & { toBase64?(): string }): string {
  if (bytes.toBase64) return bytes.toBase64();
  const chunk = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunk) {
    // Pass the view directly, avoiding a second array of byte values.
    binary += Reflect.apply(String.fromCharCode, null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function b64ByteLength(b64: string): number {
  const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return (b64.length / 4) * 3 - padding;
}

function dataUrlPayload(content: string): string | null {
  const match = /^data:[^;]+;base64,(.+)$/s.exec(content.trim());
  return match?.[1] ?? null;
}

function bytesForWrite(path: string, content: string): Uint8Array {
  const fromDataUrl = dataUrlPayload(content);
  if (fromDataUrl) return b64ToBytes(fromDataUrl);
  if (vaultFileLanguageFromPath(path) === "image") return b64ToBytes(content);
  return new TextEncoder().encode(content);
}

function textFromBytes(path: string, bytes: Uint8Array): VaultFileContent {
  // Keep a leading BOM. fatal refuses bytes that are not UTF-8 instead of writing U+FFFD later.
  const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  return { language: vaultFileLanguageFromPath(path), content };
}

function pathKindFlags(path: string): {
  editable: boolean;
  viewable: boolean;
  image: boolean;
  ranged: boolean;
} {
  if (isInternalVaultPath(path)) {
    return { editable: false, viewable: false, image: false, ranged: false };
  }
  const language = vaultFileLanguageFromPath(path);
  return {
    editable: isTextLanguage(language),
    viewable: language !== "binary",
    image: language === "image",
    ranged: language === "pdf" || isMediaLanguage(language),
  };
}

function previewKind(path: string): PreviewKind {
  const language = vaultFileLanguageFromPath(path);
  if (isMediaLanguage(language)) return "media";
  if (language === "pdf" || language === "image") return language;
  return "text";
}

async function readText(
  rpc: LiveVaultFileSystemRpc,
  id: string,
  path: string,
  maxBytes?: number,
): Promise<VaultFileContent> {
  const chunks: Uint8Array[] = [];
  let joined: Uint8Array | undefined;
  let total = 0;
  try {
    for (;;) {
      const read = await rpc.readRange(id, path, total, VAULT_FS_INLINE_CHUNK_BYTES);
      const bytes = b64ToBytes(read.contentB64);
      if (!bytes.length) break;
      chunks.push(bytes);
      total += bytes.length;
      if (maxBytes != null && total > maxBytes) throw new FilePreviewTooLargeError();
      if (bytes.length < VAULT_FS_INLINE_CHUNK_BYTES) break;
    }
    if (chunks.length === 1) return textFromBytes(path, chunks[0]);

    // Decode once so UTF-8 characters spanning two reads stay intact.
    joined = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      joined.set(chunk, offset);
      offset += chunk.length;
    }
    return textFromBytes(path, joined);
  } finally {
    joined?.fill(0);
    for (const chunk of chunks) chunk.fill(0);
  }
}

/**
 * A file as base64, joined from what core sent. An image goes to the viewer in
 * this form, so its bytes are not decoded in JS only to be encoded again.
 */
async function readAllB64(
  rpc: LiveVaultFileSystemRpc,
  id: string,
  path: string,
  maxBytes: number,
): Promise<string> {
  const chunks: string[] = [];
  let offset = 0;
  for (;;) {
    const { contentB64 } = await rpc.readRange(id, path, offset, VAULT_FS_JOINABLE_CHUNK_BYTES);
    const byteLength = b64ByteLength(contentB64);
    if (byteLength === 0) break;
    if (offset + byteLength > maxBytes) throw new FilePreviewTooLargeError();
    chunks.push(contentB64);
    offset += byteLength;
    if (byteLength < VAULT_FS_JOINABLE_CHUNK_BYTES) break;
  }
  return chunks.join("");
}

async function writeAllBytes(
  rpc: LiveVaultFileSystemRpc,
  id: string,
  path: string,
  bytes: Uint8Array,
): Promise<number> {
  // Only bytesForWrite transfers ownership. Imported sources may lend views.
  try {
    return await writeAllBytesFromSource(rpc, id, path, {
      size: bytes.byteLength,
      slice: async (start, end) => bytes.subarray(start, end),
    });
  } finally {
    bytes.fill(0);
  }
}

async function writeAllBytesFromSource(
  rpc: LiveVaultFileSystemRpc,
  id: string,
  path: string,
  source: VaultBinaryByteSource,
): Promise<number> {
  if (source.size === 0) {
    return rpc.write(id, path, "");
  }
  if (source.size < 0) {
    let offset = 0;
    for (;;) {
      const bytes = await source.slice(offset, offset + VAULT_FS_INLINE_CHUNK_BYTES);
      if (bytes.byteLength === 0) break;
      if (offset === 0 && bytes.byteLength < VAULT_FS_INLINE_CHUNK_BYTES) {
        return rpc.write(id, path, bytesToB64(bytes));
      }
      await rpc.writeRange(id, path, offset, bytesToB64(bytes));
      offset += bytes.byteLength;
      if (bytes.byteLength < VAULT_FS_INLINE_CHUNK_BYTES) break;
    }
    return offset === 0 ? rpc.write(id, path, "") : rpc.truncate(id, path, offset);
  }
  if (source.size <= VAULT_FS_INLINE_CHUNK_BYTES) {
    const bytes = await source.slice(0, source.size);
    return rpc.write(id, path, bytesToB64(bytes));
  }
  let offset = 0;
  while (offset < source.size) {
    const end = Math.min(offset + VAULT_FS_INLINE_CHUNK_BYTES, source.size);
    const bytes = await source.slice(offset, end);
    await rpc.writeRange(id, path, offset, bytesToB64(bytes));
    offset = end;
  }
  return rpc.truncate(id, path, source.size);
}

/** Shared live adapter — desktop daemon and native FFI pass their `rpc*` fns. */
export function createLiveVaultFileSystemService(
  rpc: LiveVaultFileSystemRpc,
): VaultFileSystemService {
  return {
    resetSession() {
      /* Session lives in upriv-core RAM; close/purge is vault_close. */
    },

    async getTreeRevision(vaultId) {
      return rpc.revision(vaultId);
    },

    async listFolders(vaultId, paths) {
      return parseFolderListings(await rpc.list(vaultId, paths));
    },

    async searchTree(vaultId, query) {
      return parseTreeSearchResult(await rpc.search(vaultId, query));
    },

    async listProblems(vaultId) {
      return parseProblemFiles(await rpc.problems(vaultId)).files;
    },

    async statPaths(vaultId, paths) {
      return parsePathKinds(await rpc.stat(vaultId, paths));
    },

    async getFileContent(vaultId, path) {
      // Hidden from the editor, but this is the persisted open-tab snapshot.
      const { viewable, ranged, image } = pathKindFlags(path);
      if (!isInternalVaultPath(path) && (!viewable || ranged)) {
        return { language: vaultFileLanguageFromPath(path), content: "" };
      }
      try {
        if (image) {
          const b64 = await readAllB64(rpc, vaultId, path, VAULT_FS_PREVIEW_MAX_BYTES);
          return { language: "image", content: imageDataUrlFromBase64(b64, path) };
        }
        const maxBytes = isInternalVaultPath(path) ? undefined : VAULT_FS_PREVIEW_MAX_BYTES;
        return await readText(rpc, vaultId, path, maxBytes);
      } catch (error) {
        if (isRpcError(error) && error.code === VAULT_ERROR_CODES.PATH_NOT_FOUND) {
          return null;
        }
        throw error;
      }
    },

    async previewFits(vaultId, path): Promise<PreviewFit> {
      return parsePreviewFit(await rpc.previewFits(vaultId, path, previewKind(path)));
    },

    async readRange(vaultId, path, offset, length) {
      return b64ToBytes((await rpc.readRange(vaultId, path, offset, length)).contentB64);
    },

    isFileEditable(_vaultId, path) {
      return pathKindFlags(path).editable;
    },

    isFileViewable(_vaultId, path) {
      return pathKindFlags(path).viewable;
    },

    isFileImage(_vaultId, path) {
      return pathKindFlags(path).image;
    },

    readsByRange(_vaultId, path) {
      return pathKindFlags(path).ranged;
    },

    async setFileContent(vaultId, path, content) {
      return writeAllBytes(rpc, vaultId, path, bytesForWrite(path, content));
    },

    async createFile(vaultId, parentPath, baseName) {
      try {
        const created = await rpc.createFile(vaultId, parentPath, baseName);
        return created.path;
      } catch {
        return null;
      }
    },

    async importFile(vaultId, parentPath, fileName, content) {
      const created = await rpc.createFile(vaultId, parentPath, fileName);
      try {
        await writeAllBytes(rpc, vaultId, created.path, bytesForWrite(created.path, content));
        return created.path;
      } catch (error) {
        await rpc.delete(vaultId, [created.path]).catch(() => undefined);
        throw error;
      }
    },

    async importFileFromBytes(vaultId, parentPath, fileName, source) {
      const created = await rpc.createFile(vaultId, parentPath, fileName);
      try {
        await writeAllBytesFromSource(rpc, vaultId, created.path, source);
        return created.path;
      } catch (error) {
        await rpc.delete(vaultId, [created.path]).catch(() => undefined);
        throw error;
      }
    },

    async importFileFromOsPath(vaultId, parentPath, fileName, osPath, sourceFolder, job) {
      const created = await rpc.importOsFile(
        vaultId,
        parentPath,
        fileName,
        osPath,
        sourceFolder,
        job,
      );
      return created.path;
    },

    importRoom: (request) => rpc.importRoom(request),

    async createFolder(vaultId, parentPath, baseName) {
      try {
        const created = await rpc.createFolder(vaultId, parentPath, baseName);
        return created.path;
      } catch {
        return null;
      }
    },

    async ensureFolder(vaultId, parentPath, folderName) {
      const created = await rpc.ensureFolder(vaultId, parentPath, folderName);
      return created.path;
    },

    async renamePath(vaultId, path, newName) {
      try {
        const renamed = await rpc.rename(vaultId, path, newName);
        return renamed.path;
      } catch {
        return null;
      }
    },

    async deletePaths(vaultId, paths, job) {
      try {
        const deleted = await rpc.delete(vaultId, paths, job);
        return deleted.stopped ? "stopped" : "deleted";
      } catch (error) {
        if (isJobStopped(error)) return "cancelled";
        // Already gone: the import never created it, or another delete won.
        return isRpcError(error) && error.code === VAULT_ERROR_CODES.PATH_NOT_FOUND
          ? "deleted"
          : "failed";
      }
    },

    async movePaths(vaultId, fromPaths, toFolderPath) {
      return (await rpc.move(vaultId, fromPaths, toFolderPath)).moved;
    },

    osPath(vaultId, path) {
      return rpc.osPath(vaultId, path);
    },

    async sendToFolder(vaultId, paths) {
      const sent = await rpc.plainSend(vaultId, paths);
      return sent.files;
    },

    removeFromFolder: (vaultId, paths) => rpc.plainUnsend(vaultId, paths),

    async syncPlainFolder(vaultId) {
      try {
        await rpc.plainSync(vaultId);
      } catch (error) {
        if (isRpcError(error) && error.code === VAULT_ERROR_CODES.VAULT_NOT_OPEN) return;
        throw error;
      }
    },

    async getUnclaimed(vaultId) {
      return parseUnclaimedItems(await rpc.unclaimedList(vaultId));
    },

    putBackUnclaimed: (vaultId, names) => rpc.unclaimedPutBack(vaultId, names),

    deleteUnclaimed: (vaultId, names, job) => rpc.unclaimedDelete(vaultId, names, job),

    copyText: (vaultId, text) => rpc.clipboardWrite(vaultId, text),

    languageFromPath(path): VaultFileLanguage {
      return vaultFileLanguageFromPath(path);
    },
  };
}
