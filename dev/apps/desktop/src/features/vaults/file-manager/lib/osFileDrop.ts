import {
  IMPORT_BLOCK_REASON_I18N,
  importBlockedList,
  type ImportBlockReason,
  type ImportBlocked,
  type ImportBlockedItem,
} from "@upriv/shared";
import { relativePathFromImportFile } from "./vaultImportPaths";

export interface DroppedImportFile {
  file: File;
  relativePath: string;
  osPath?: string;
  byteSize?: number;
}

export type FileDropEvent = {
  preventDefault: () => void;
  stopPropagation: () => void;
  dataTransfer: DataTransfer | null;
};

type FileSystemEntryLike = {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
};

type FileSystemFileEntryLike = FileSystemEntryLike & {
  file: (success: (file: File) => void, error?: (error: DOMException) => void) => void;
};

type FileSystemDirectoryEntryLike = FileSystemEntryLike & {
  createReader: () => FileSystemDirectoryReaderLike;
};

type FileSystemDirectoryReaderLike = {
  readEntries: (
    success: (entries: FileSystemEntryLike[]) => void,
    error?: (error: DOMException) => void,
  ) => void;
};

const OS_FILE_DRAG_TYPES = [
  "Files",
  "text/uri-list",
  "application/x-moz-file",
  "application/vnd.portal.filetransfer",
  "application/vnd.portal.files",
  "x-special/gnome-copied-files",
] as const;

/**
 * What the browser itself reads of the dropped folders, for a drop that tells
 * no path. An item it cannot read is named, and the walk goes on.
 */
type EntryWalk = { files: DroppedImportFile[]; blocked: ImportBlockedItem[] };

export type OsDropSnapshot = {
  files: DroppedImportFile[];
  pending: Promise<EntryWalk>;
  osPaths: string[];
  hasDirectory: boolean;
  /** XDG FileTransfer portal key (GTK4/Nautilus). */
  portalKey?: string;
};

function dataTransferHasOsFileType(types: DataTransfer["types"] | undefined): boolean {
  if (!types) return false;
  const contains = (types as unknown as { contains?: (type: string) => boolean }).contains;
  if (typeof contains === "function") {
    return OS_FILE_DRAG_TYPES.some((type) => contains.call(types, type));
  }
  try {
    return Array.from(types as ArrayLike<string>).some((type) =>
      (OS_FILE_DRAG_TYPES as readonly string[]).includes(type),
    );
  } catch {
    return false;
  }
}

export function isOsFileDrag(event: FileDropEvent): boolean {
  const transfer = event.dataTransfer;
  if (!transfer) return false;
  if (dataTransferHasOsFileType(transfer.types)) return true;
  try {
    if (transfer.files && transfer.files.length > 0) return true;
  } catch {
    /* FileList may be unavailable during dragover */
  }
  try {
    const items = transfer.items;
    if (items && Array.from(items).some((item) => item.kind === "file")) return true;
  } catch {
    /* DataTransferItemList may be restricted */
  }
  return false;
}

function dragTypeCount(types: DataTransfer["types"] | undefined): number {
  if (!types) return 0;
  try {
    return Array.from(types as ArrayLike<string>).length;
  } catch {
    return 0;
  }
}

/**
 * True for an OS file drag, including a Linux dragover whose type list is still empty.
 * `drop` does not fire unless dragover called `preventDefault`.
 */
export function isPotentialOsFileDrag(event: FileDropEvent): boolean {
  if (isOsFileDrag(event)) return true;
  const transfer = event.dataTransfer;
  if (!transfer) return false;
  return dragTypeCount(transfer.types) === 0;
}

/**
 * HTML5/Electron: drop never fires unless the last dragover called preventDefault.
 * Linux often leaves `types` empty during dragover — do not gate on isOsFileDrag.
 */
export function allowFileManagerDrop(
  event: { preventDefault: () => void; dataTransfer: DataTransfer | null },
  dropEffect: "copy" | "move" | "none" = "copy",
): void {
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = dropEffect;
}

function entryFromDataTransferItem(item: DataTransferItem): FileSystemEntryLike | null {
  const webkitEntry = (
    item as DataTransferItem & {
      webkitGetAsEntry?: () => FileSystemEntryLike | null;
    }
  ).webkitGetAsEntry?.();
  return webkitEntry ?? null;
}

/**
 * `osPath` with forward slashes and none at its end. A backslash is a separator
 * only on Windows.
 */
function normalizeOsPath(osPath: string): string {
  const windows = /^(?:[A-Za-z]:|\\\\)/u.test(osPath);
  const normalized = (windows ? osPath.replace(/\\/g, "/") : osPath).replace(/\/+$/u, "");
  // `C:\` would otherwise become `C:`, which Node treats as a relative cwd.
  if (/^[A-Za-z]:$/u.test(normalized)) return `${normalized}/`;
  return normalized;
}

function basenameFromOsPath(osPath: string): string {
  const normalized = normalizeOsPath(osPath);
  if (!normalized) return "";
  const parts = normalized.split("/");
  return parts[parts.length - 1] ?? "";
}

function isWinDrivePath(path: string): boolean {
  return /^[A-Za-z]:\//.test(path);
}

/** Windows paths compare case-insensitively. Linux and macOS stay case-sensitive. */
function pathKey(path: string): string {
  return isWinDrivePath(path) ? path.toLowerCase() : path;
}

function pathCovers(root: string, candidate: string): boolean {
  const rootKey = pathKey(normalizeOsPath(root));
  const key = pathKey(normalizeOsPath(candidate));
  if (!rootKey || !key) return false;
  if (key === rootKey) return true;
  const prefix = rootKey.endsWith("/") ? rootKey : `${rootKey}/`;
  return key.startsWith(prefix);
}

/** Drop a path when an ancestor directory in the same drop will already be walked. */
function rootOsPaths(paths: readonly string[]): string[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of paths) {
    const path = normalizeOsPath(raw);
    if (!path) continue;
    const key = pathKey(path);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(path);
  }
  return unique.filter(
    (path) => !unique.some((other) => other !== path && pathCovers(other, path)),
  );
}

function fileUrlToPath(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "file:") return null;
    let osPath = decodeURIComponent(parsed.pathname);
    if (/^\/[A-Za-z]:\//.test(osPath)) osPath = osPath.slice(1);
    return osPath || null;
  } catch {
    return null;
  }
}

function absolutePathFromFile(file: File): string | undefined {
  if (typeof window === "undefined") return undefined;
  const api = window.upriv;
  if (!api || typeof api.getPathForFile !== "function") return undefined;
  try {
    return api.getPathForFile(file) || undefined;
  } catch {
    return undefined;
  }
}

function droppedFileName(file: File): string {
  if (file.name) return file.name;
  const osPath = absolutePathFromFile(file);
  return osPath ? basenameFromOsPath(osPath) : "";
}

function fileWithDisplayName(file: File): File | null {
  const name = droppedFileName(file);
  if (!name) return null;
  if (file.name === name) return file;
  try {
    Object.defineProperty(file, "name", { value: name, configurable: true });
    return file;
  } catch {
    return new File([file], name, { type: file.type, lastModified: file.lastModified });
  }
}

function droppedFromFile(file: File): DroppedImportFile | null {
  const named = fileWithDisplayName(file);
  if (!named) return null;
  const relative = relativePathFromImportFile(named);
  const osPath = absolutePathFromFile(named) ?? absolutePathFromFile(file);
  return {
    file: named,
    relativePath: relative || named.name,
    ...(osPath ? { osPath, byteSize: named.size > 0 ? named.size : undefined } : {}),
  };
}

function readTransferData(transfer: DataTransfer, type: string): string {
  try {
    return transfer.getData(type) ?? "";
  } catch {
    return "";
  }
}

function readUriList(transfer: DataTransfer): string {
  const listed = readTransferData(transfer, "text/uri-list");
  if (listed.trim()) return listed;
  const plain = readTransferData(transfer, "text/plain");
  if (plain.includes("file:")) return plain;
  return "";
}

function readPortalTransferKey(transfer: DataTransfer): string | undefined {
  for (const type of [
    "application/vnd.portal.filetransfer",
    "application/vnd.portal.files",
  ] as const) {
    const key = readTransferData(transfer, type).trim();
    if (key) return key;
  }
  return undefined;
}

function collectOsPaths(transfer: DataTransfer, files: File[]): string[] {
  const paths = new Set<string>();
  for (const file of files) {
    const osPath = absolutePathFromFile(file);
    if (osPath) paths.add(osPath);
  }
  for (const line of readUriList(transfer).split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const osPath = fileUrlToPath(trimmed);
    if (osPath) paths.add(osPath);
  }
  // Nautilus also offers `x-special/gnome-copied-files`: "copy\nfile:///..."
  for (const line of readTransferData(transfer, "x-special/gnome-copied-files").split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed === "copy" || trimmed === "cut" || trimmed === "link") continue;
    const osPath = fileUrlToPath(trimmed);
    if (osPath) paths.add(osPath);
  }
  return [...paths];
}

type DroppedStatRow = { relativePath: string; osPath: string; size: number };

/** A dropped path the main process could not `lstat`, and why. */
type UnreadableRoot = { osPath: string; reason: ImportBlockReason };

type OsPathWalk = {
  files: DroppedImportFile[];
  /** Every folder walked, as a file's `relativePath`, each after its parent. */
  folders: string[];
  unreadable: UnreadableRoot[];
  blocked: ImportBlockedItem[];
  blockedCount: number;
  truncated: boolean;
};

export type ListedOsDrop = {
  files: DroppedImportFile[];
  /** Every folder of the drop, empty ones too, as a file's `relativePath`. */
  folders: string[];
  /** Free memory ran short before every file was listed: `files` holds a part. */
  truncated: boolean;
  /** Items of the drop that cannot be imported; `null` when every one can. */
  blocked: ImportBlocked | null;
};

function isStatRow(value: unknown): value is DroppedStatRow {
  if (!value || typeof value !== "object") return false;
  const row = value as DroppedStatRow;
  return (
    typeof row.relativePath === "string" &&
    typeof row.osPath === "string" &&
    typeof row.size === "number"
  );
}

/** A reason Upriv does not know still blocks; it reads as unreadable. */
function blockReason(raw: unknown): ImportBlockReason {
  return typeof raw === "string" &&
    Object.prototype.hasOwnProperty.call(IMPORT_BLOCK_REASON_I18N, raw)
    ? (raw as ImportBlockReason)
    : "unreadable";
}

function blockedItems(
  value: unknown,
  key: "path" | "osPath",
): { path: string; reason: ImportBlockReason }[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const record = item as Record<string, unknown>;
    const path = record[key];
    if (typeof path !== "string" || !path) return [];
    return [{ path, reason: blockReason(record.reason) }];
  });
}

function statRowsFromApi(stats: unknown): Omit<OsPathWalk, "files"> & { rows: DroppedStatRow[] } {
  const record = (stats && typeof stats === "object" ? stats : {}) as Record<string, unknown>;
  const blocked = blockedItems(record.blocked, "path");
  return {
    rows: Array.isArray(record.files) ? record.files.filter(isStatRow) : [],
    folders: Array.isArray(record.folders)
      ? record.folders.filter((folder): folder is string => typeof folder === "string")
      : [],
    unreadable: blockedItems(record.unreadable, "osPath").map(({ path, reason }) => ({
      osPath: path,
      reason,
    })),
    blocked,
    blockedCount:
      typeof record.blockedCount === "number" && Number.isFinite(record.blockedCount)
        ? Math.max(Math.floor(record.blockedCount), blocked.length)
        : blocked.length,
    truncated: record.truncated === true,
  };
}

function fileFromStat(row: DroppedStatRow): DroppedImportFile {
  const name = row.relativePath.split("/").pop() || "file";
  return {
    file: new File([], name),
    relativePath: row.relativePath,
    osPath: row.osPath,
    byteSize: row.size,
  };
}

async function filesFromOsPaths(paths: string[]): Promise<OsPathWalk | null> {
  if (paths.length === 0) return null;
  const api = typeof window === "undefined" ? undefined : window.upriv;
  if (typeof api?.statDroppedPaths !== "function") return null;
  const { rows, ...walk } = statRowsFromApi(await api.statDroppedPaths(paths));
  return { files: rows.map(fileFromStat), ...walk };
}

function blobWhenPathUnreadable(dropped: DroppedImportFile): DroppedImportFile | null {
  if (dropped.file.size <= 0) return null;
  return { file: dropped.file, relativePath: dropped.relativePath };
}

function readAllDirectoryEntries(
  reader: FileSystemDirectoryReaderLike,
): Promise<FileSystemEntryLike[]> {
  return new Promise((resolve, reject) => {
    const collected: FileSystemEntryLike[] = [];

    const readBatch = () => {
      reader.readEntries((batch) => {
        if (batch.length === 0) {
          resolve(collected);
          return;
        }
        collected.push(...batch);
        readBatch();
      }, reject);
    };

    readBatch();
  });
}

function entryBlockReason(error: unknown): ImportBlockReason {
  switch ((error as DOMException | undefined)?.name) {
    case "NotFoundError":
      return "missing";
    case "SecurityError":
    case "NotAllowedError":
      return "permission";
    // The system's name for the item is not text.
    case "EncodingError":
      return "name";
    default:
      return "unreadable";
  }
}

async function collectEntryFiles(
  entry: FileSystemEntryLike,
  prefix: string,
  out: EntryWalk,
): Promise<void> {
  const path = prefix ? `${prefix}/${entry.name}` : entry.name;
  let children: FileSystemEntryLike[] = [];
  try {
    if (entry.isFile) {
      const file = await new Promise<File>((resolve, reject) => {
        (entry as FileSystemFileEntryLike).file(resolve, reject);
      });
      const dropped = droppedFromFile(file);
      if (!dropped) return;
      const relativePath = prefix ? `${prefix}/${dropped.file.name}` : dropped.relativePath;
      out.files.push({ ...dropped, relativePath });
    } else if (entry.isDirectory) {
      children = await readAllDirectoryEntries(
        (entry as FileSystemDirectoryEntryLike).createReader(),
      );
    }
  } catch (error) {
    out.blocked.push({ path, reason: entryBlockReason(error) });
  }
  await Promise.all(children.map((child) => collectEntryFiles(child, path, out)));
}

async function collectEntryFilesLater(entry: FileSystemEntryLike): Promise<EntryWalk> {
  const out: EntryWalk = { files: [], blocked: [] };
  await collectEntryFiles(entry, "", out);
  return out;
}

function noEntries(): Promise<EntryWalk> {
  return Promise.resolve({ files: [], blocked: [] });
}

export function snapshotLooksLikeOsImport(snapshot: OsDropSnapshot): boolean {
  return (
    snapshot.files.length > 0 ||
    snapshot.hasDirectory ||
    snapshot.osPaths.length > 0 ||
    Boolean(snapshot.portalKey)
  );
}

/**
 * Copy File / FileSystemEntry / file: URI handles during the drop event.
 * Chromium clears `dataTransfer` after the handler returns; do not await first.
 *
 * `pathsOnly` skips reading directory entries. Create-vault needs the folder path,
 * and the daemon walks that folder later.
 */
export function snapshotOsFileDrop(
  event: FileDropEvent,
  options?: { pathsOnly?: boolean },
): OsDropSnapshot {
  const transfer = event.dataTransfer;
  if (!transfer) {
    return { files: [], pending: noEntries(), osPaths: [], hasDirectory: false };
  }

  const files: DroppedImportFile[] = [];
  const pending: Promise<EntryWalk>[] = [];
  const rawFiles = Array.from(transfer.files ?? []);
  let hasDirectory = false;
  const items = Array.from(transfer.items ?? []);

  for (const item of items) {
    if (item.kind !== "file") continue;
    const entry = entryFromDataTransferItem(item);
    if (entry?.isDirectory) {
      hasDirectory = true;
      if (!options?.pathsOnly) pending.push(collectEntryFilesLater(entry));
      continue;
    }

    const asFile = item.getAsFile();
    if (asFile) rawFiles.push(asFile);
    const dropped = asFile ? droppedFromFile(asFile) : null;
    if (dropped) {
      files.push(dropped);
      continue;
    }
    if (entry?.isFile) pending.push(collectEntryFilesLater(entry));
  }

  if (files.length === 0 && pending.length === 0) {
    for (const file of rawFiles) {
      const dropped = droppedFromFile(file);
      if (dropped) files.push(dropped);
    }
  }

  return {
    files,
    hasDirectory,
    osPaths: collectOsPaths(transfer, rawFiles),
    portalKey: readPortalTransferKey(transfer),
    pending: Promise.all(pending).then((walks) => ({
      files: walks.flatMap((walk) => walk.files),
      blocked: walks.flatMap((walk) => walk.blocked),
    })),
  };
}

/** The folder at `osPath`, chosen in the folder picker, walked as a dropped one is. */
export function pickedFolderSnapshot(osPath: string): OsDropSnapshot {
  return { files: [], pending: noEntries(), osPaths: [osPath], hasDirectory: true };
}

/** Absolute dropped paths. A file inside a dropped folder is not a separate root. */
export async function droppedOsRootPaths(snapshot: OsDropSnapshot): Promise<string[]> {
  const osPaths = [...snapshot.osPaths];
  if (snapshot.portalKey) {
    const api = typeof window === "undefined" ? undefined : window.upriv;
    if (api && typeof api.retrievePortalDrop === "function") {
      try {
        const portalPaths = await api.retrievePortalDrop(snapshot.portalKey);
        for (const portalPath of portalPaths) {
          if (portalPath) osPaths.push(portalPath);
        }
      } catch {
        /* portal retrieve is best-effort */
      }
    }
  }
  return rootOsPaths(osPaths);
}

/**
 * The drop's blocked items, or `null` when there are none. A dropped path the
 * main process could not `lstat` is one unless the drop itself handed over
 * its bytes. `whole` when nothing of the drop can be imported.
 */
function dropBlocked(
  walk: OsPathWalk,
  collected: readonly DroppedImportFile[],
  files: readonly DroppedImportFile[],
): ImportBlocked | null {
  const items = [...walk.blocked];
  let count = walk.blockedCount;
  for (const root of walk.unreadable) {
    const held = collected.some(
      (dropped) =>
        dropped.osPath !== undefined &&
        pathCovers(root.osPath, dropped.osPath) &&
        blobWhenPathUnreadable(dropped) !== null,
    );
    if (held) continue;
    items.push({ path: basenameFromOsPath(root.osPath) || root.osPath, reason: root.reason });
    count += 1;
  }
  return count > 0 ? importBlockedList(items, count, files.length === 0) : null;
}

export async function listFilesFromOsDropSnapshot(snapshot: OsDropSnapshot): Promise<ListedOsDrop> {
  const entries = await snapshot.pending;
  const collected = [...snapshot.files, ...entries.files];
  const fromEntries = (): ListedOsDrop => ({
    files: collected,
    folders: [],
    truncated: false,
    blocked:
      entries.blocked.length > 0
        ? importBlockedList(entries.blocked, entries.blocked.length, collected.length === 0)
        : null,
  });

  const roots = await droppedOsRootPaths(snapshot);
  // Prefer OS paths whenever available: Linux folder drops arrive as a single
  // `File` with a non-zero directory size (often 4096), not an empty stub.
  // A root the main process could not stat keeps its browser `File` bytes. What
  // the browser could not read, the main process reaches by its path or names.
  if (roots.length > 0) {
    const fromDisk = await filesFromOsPaths(roots);
    if (!fromDisk) return fromEntries();
    const listed = (files: DroppedImportFile[]): ListedOsDrop => ({
      files,
      folders: fromDisk.folders,
      truncated: fromDisk.truncated,
      blocked: dropBlocked(fromDisk, collected, files),
    });
    if (fromDisk.unreadable.length === 0) {
      if (fromDisk.files.length > 0) return listed(fromDisk.files);
      const walked = new Set(roots.map((root) => pathKey(root)));
      return listed(
        collected.filter((dropped) => {
          if (!dropped.osPath) return true;
          return !walked.has(pathKey(normalizeOsPath(dropped.osPath)));
        }),
      );
    }
    const kept = collected.flatMap((dropped) => {
      if (!dropped.osPath) return [dropped];
      const unread = fromDisk.unreadable.some((root) =>
        pathCovers(root.osPath, dropped.osPath ?? ""),
      );
      if (!unread) return [];
      const blob = blobWhenPathUnreadable(dropped);
      return blob ? [blob] : [];
    });
    return listed([...fromDisk.files, ...kept]);
  }
  return fromEntries();
}

export function beginOsFileImport(
  event: FileDropEvent,
  parentPath: string,
  importSnapshot: (parentPath: string, snapshot: OsDropSnapshot) => void | Promise<void>,
  onError: (error: unknown) => void,
): boolean {
  const snapshot = snapshotOsFileDrop(event);
  if (!snapshotLooksLikeOsImport(snapshot)) return false;
  event.preventDefault();
  event.stopPropagation();
  void Promise.resolve(importSnapshot(parentPath, snapshot)).catch(onError);
  return true;
}

export function filesFromFileInput(fileList: FileList | null): DroppedImportFile[] {
  return Array.from(fileList ?? [])
    .map((file) => droppedFromFile(file))
    .filter((dropped): dropped is DroppedImportFile => dropped !== null);
}
