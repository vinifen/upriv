import { Platform } from "react-native";
import { toByteArray } from "base64-js";
import {
  EncodingType,
  cacheDirectory,
  deleteAsync,
  getInfoAsync,
  readAsStringAsync,
  StorageAccessFramework,
} from "expo-file-system";
import { VAULT_FS_INLINE_CHUNK_BYTES, type VaultBinaryByteSource } from "@upriv/shared";
import type { SafDocument } from "upriv-core";
import { nativePickedTrees } from "@/platform/native/pickedTrees";
import { checkTree, listTreeFolder } from "@/platform/native/safDataFolder";
import { safDocumentName } from "./safDocumentName";

export interface MobileImportFile {
  name: string;
  relativePath: string;
  uri: string;
  size: number;
  cacheUri?: string;
}

/** What a walk of a picked folder found. Every path starts with the picked folder's name. */
export interface ListedImportFolder {
  directoryUri: string;
  folderName: string;
  files: MobileImportFile[];
  /** Every folder inside the picked one, each after its parent. */
  directories: string[];
  /** The folders of `directories` that could not be listed. */
  unreadable: string[];
}

export interface ListGrantedImportFolderOptions {
  /** Called with the files known so far after each folder, before the walk finishes. */
  onSnapshot?: (files: readonly MobileImportFile[]) => void;
  /** Stop before the next directory. Rows already reported stay listed. */
  shouldStop?: () => boolean;
}

export class DocumentPickerUnavailableError extends Error {
  constructor() {
    super("DOCUMENT_PICKER_UNAVAILABLE");
    this.name = "DocumentPickerUnavailableError";
  }
}

export class FolderPickerUnavailableError extends Error {
  constructor() {
    super("FOLDER_PICKER_UNAVAILABLE");
    this.name = "FolderPickerUnavailableError";
  }
}

type DocumentPickerModule = typeof import("expo-document-picker");

function isNativeModuleMissing(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /ExpoDocumentPicker|native module/i.test(message);
}

function loadDocumentPicker(): DocumentPickerModule {
  try {
    return require("expo-document-picker") as DocumentPickerModule;
  } catch (error) {
    if (isNativeModuleMissing(error)) throw new DocumentPickerUnavailableError();
    throw error;
  }
}

const pendingCacheWipeUris = new Set<string>();
let wipeFailedReporter: (() => void) | null = null;
let wipeFailLogged = false;

/** Product logger hook — never pass the cache URI. */
export function setPickerCacheWipeFailedReporter(reporter: (() => void) | null): void {
  wipeFailedReporter = reporter;
}

/** Picker copies into app cache so we can read SAF URIs — wipe after import. */
async function wipePickerCacheCopy(uri: string): Promise<void> {
  if (!cacheDirectory || !uri.startsWith(cacheDirectory)) return;
  try {
    await deleteAsync(uri, { idempotent: true });
    pendingCacheWipeUris.delete(uri);
    if (pendingCacheWipeUris.size === 0) wipeFailLogged = false;
  } catch {
    pendingCacheWipeUris.add(uri);
    if (!wipeFailLogged) {
      wipeFailLogged = true;
      wipeFailedReporter?.();
    }
  }
}

/** Retry failed picker-cache deletes. */
export async function retryPendingPickerCacheWipes(): Promise<void> {
  const uris = [...pendingCacheWipeUris];
  for (const uri of uris) {
    await wipePickerCacheCopy(uri);
  }
}

export async function finishMobileImportSession(
  files: readonly MobileImportFile[],
  releaseSafTree?: string,
): Promise<void> {
  for (const file of files) {
    if (file.cacheUri) await wipePickerCacheCopy(file.cacheUri);
  }
  await retryPendingPickerCacheWipes();
  if (releaseSafTree) nativePickedTrees.release(releaseSafTree);
}

/**
 * Whether a picked folder still answers: its grant holds and its volume is
 * there. Asked after one of its documents could not be read, to tell a
 * document gone from the folder gone.
 */
export async function pickedFolderAnswers(treeUri: string): Promise<boolean> {
  try {
    checkTree(treeUri);
    return true;
  } catch {
    return false;
  }
}

/** `file://` / absolute path the native core can `File::open`. Not `content://`. */
export function nativeOsPathFromImportUri(uri: string): string | null {
  const trimmed = uri.trim();
  if (!trimmed || trimmed.startsWith("content:")) return null;
  if (trimmed.startsWith("file:")) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "file:") return null;
      let osPath = decodeURIComponent(parsed.pathname);
      if (/^\/[A-Za-z]:\//.test(osPath)) osPath = osPath.slice(1);
      return osPath || null;
    } catch {
      return null;
    }
  }
  if (trimmed.startsWith("/")) return trimmed;
  return null;
}

async function uriSize(uri: string, hinted?: number): Promise<number> {
  if (hinted && hinted > 0) return hinted;
  try {
    const info = await getInfoAsync(uri);
    if (info.exists && "size" in info && typeof info.size === "number" && info.size > 0) {
      return info.size;
    }
  } catch {
    /* size unknown */
  }
  return -1;
}

export async function uriByteSource(file: MobileImportFile): Promise<VaultBinaryByteSource> {
  const size = await uriSize(file.uri, file.size);
  if (size === 0) {
    return { size: 0, slice: async () => new Uint8Array() };
  }
  if (size < 0) {
    const b64 = await readAsStringAsync(file.uri, { encoding: EncodingType.Base64 });
    const bytes = b64 ? toByteArray(b64) : new Uint8Array();
    return {
      size: bytes.byteLength,
      slice: async (start, end) => bytes.subarray(start, end),
    };
  }
  return {
    size,
    slice: async (start, end) => {
      const length = Math.min(Math.max(0, end - start), VAULT_FS_INLINE_CHUNK_BYTES);
      if (length === 0) return new Uint8Array();
      const b64 = await readAsStringAsync(file.uri, {
        encoding: EncodingType.Base64,
        position: start,
        length,
      });
      if (!b64) return new Uint8Array();
      return toByteArray(b64);
    },
  };
}

/**
 * System file picker — flat multi-file pick (no folder tree).
 * Returns `null` when the user cancels.
 */
export async function pickImportFiles(): Promise<MobileImportFile[] | null> {
  const DocumentPicker = loadDocumentPicker();
  let result: Awaited<ReturnType<DocumentPickerModule["getDocumentAsync"]>>;
  try {
    result = await DocumentPicker.getDocumentAsync({
      type: "*/*",
      multiple: true,
      copyToCacheDirectory: Platform.OS !== "android",
    });
  } catch (error) {
    if (isNativeModuleMissing(error)) throw new DocumentPickerUnavailableError();
    throw error;
  }
  if (result.canceled || !result.assets?.length) return null;

  const out: MobileImportFile[] = [];
  for (const asset of result.assets) {
    // Core makes the name portable as it stores the file.
    const name = asset.name ?? "";
    const uri = asset.uri;
    out.push({
      name,
      relativePath: name,
      uri,
      size: typeof asset.size === "number" ? asset.size : 0,
      cacheUri: cacheDirectory && uri.startsWith(cacheDirectory) ? uri : undefined,
    });
  }
  return out;
}

/**
 * List the folder `folderUri` of the picked tree `treeUri` (empty: its top
 * folder), then each folder inside it. `folder` is its path from the picked
 * folder, whose name comes first. Every document takes one question for its
 * whole folder, and core makes each name portable as it stores it.
 */
async function collectSafTree(
  treeUri: string,
  folderUri: string,
  folder: string,
  into: ListedImportFolder,
  options?: ListGrantedImportFolderOptions,
): Promise<void> {
  if (options?.shouldStop?.()) return;
  let documents: SafDocument[];
  try {
    documents = await listTreeFolder(treeUri, folderUri);
  } catch (error) {
    // The picked folder itself leaves nothing to import.
    if (folderUri === "") throw error;
    into.unreadable.push(folder);
    return;
  }
  if (options?.shouldStop?.()) return;

  const nested: { uri: string; path: string }[] = [];
  for (const { name, uri, dir, size } of documents) {
    const path = `${folder}/${name}`;
    if (dir) {
      into.directories.push(path);
      nested.push({ uri, path });
    } else {
      into.files.push({ name, relativePath: path, uri, size: Math.max(0, size) });
    }
  }
  options?.onSnapshot?.(into.files);
  for (const inner of nested) {
    if (options?.shouldStop?.()) return;
    await collectSafTree(treeUri, inner.uri, inner.path, into, options);
  }
}

/**
 * System folder picker. Does not walk the tree.
 * Returns `null` when the user cancels. iOS has no directory picker here.
 * The caller holds the folder (`nativePickedTrees`) until it needs it no more.
 */
export async function pickImportFolderGrant(): Promise<{
  directoryUri: string;
  folderName: string;
} | null> {
  if (Platform.OS !== "android") {
    throw new FolderPickerUnavailableError();
  }
  let directoryUri: string | null = null;
  try {
    const result = await StorageAccessFramework.requestDirectoryPermissionsAsync();
    if (!result.granted) return null;
    directoryUri = result.directoryUri?.trim() || null;
  } catch {
    throw new FolderPickerUnavailableError();
  }
  if (!directoryUri) return null;
  return {
    directoryUri,
    folderName: safDocumentName(directoryUri) || "folder",
  };
}

/**
 * Walk a folder the user already granted. A folder inside it that cannot be
 * listed is named in `unreadable` and the walk goes on; the picked folder
 * itself rejects.
 */
export async function listGrantedImportFolder(
  directoryUri: string,
  folderName: string,
  options?: ListGrantedImportFolderOptions,
): Promise<ListedImportFolder> {
  const listed: ListedImportFolder = {
    directoryUri,
    folderName,
    files: [],
    directories: [],
    unreadable: [],
  };
  await collectSafTree(directoryUri, "", folderName, listed, options);
  return listed;
}
