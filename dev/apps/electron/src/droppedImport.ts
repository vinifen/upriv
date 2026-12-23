import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const MAX_DEPTH = 12;
/**
 * A name every import leaves out, as `upriv-core` `is_skipped_on_import`: a
 * plain-text folder's marker and its temporary files, and the `.upriv-meta`
 * folder of an unpacked export.
 */
function skippedOnImport(name: string): boolean {
  return name === ".upriv-meta" || name.startsWith(".upriv-plain");
}
/** Leave at least this much RAM for the OS and the vault process. */
const MIN_MEMORY_RESERVE_BYTES = 256 * 1024 * 1024;

export type DroppedImportStat = {
  relativePath: string;
  osPath: string;
  size: number;
};

/**
 * How many blocked items a drop names, as `@upriv/shared`
 * `IMPORT_BLOCKED_LIST_MAX` and core name them: the test reads it from their
 * shared contract (`vault-create/import-list.json`).
 */
export const BLOCKED_LIST_MAX = 1000;

/** Why an item of a drop cannot be imported (`@upriv/shared` `ImportBlockReason`). */
export type DroppedBlockReason = "permission" | "missing" | "unreadable" | "special" | "link";

export type DroppedBlockedItem = {
  /** From the dropped item, its own name first. */
  path: string;
  reason: DroppedBlockReason;
};

export type DroppedImportStatResult = {
  files: DroppedImportStat[];
  /**
   * Dropped paths whose own `lstat` failed, with why. The renderer may still
   * hold their bytes from the drop. An empty directory is readable and stays
   * out of this list.
   */
  unreadable: { osPath: string; reason: DroppedBlockReason }[];
  /**
   * The other items of the drop that cannot be imported: the first
   * `BLOCKED_LIST_MAX` the walk met. `blockedCount` counts every one.
   */
  blocked: DroppedBlockedItem[];
  blockedCount: number;
  /** True when free memory or depth stopped the walk before every file was listed. */
  truncated: boolean;
};

type StatBudget = {
  files: DroppedImportStat[];
  /** One in-process copy of the path list. The renderer clones it again over IPC. */
  retainedBytes: number;
  truncated: boolean;
  blocked: DroppedBlockedItem[];
  blockedCount: number;
};

/** Why `error`, from reading an item, keeps it out (as core's `read_reason`). */
function blockReason(error: unknown): DroppedBlockReason {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "EACCES" || code === "EPERM") return "permission";
  if (code === "ENOENT" || code === "ENOTDIR") return "missing";
  return "unreadable";
}

function block(budget: StatBudget, relative: string, reason: DroppedBlockReason): void {
  budget.blockedCount += 1;
  if (budget.blocked.length < BLOCKED_LIST_MAX) {
    budget.blocked.push({ path: relative.replace(/\\/g, "/"), reason });
  }
}

/** Bytes for one path pair in one heap (UTF-16 strings plus a small object). */
function statEntryBytes(relativePath: string, osPath: string): number {
  return (relativePath.length + osPath.length) * 2 + 192;
}

function memoryCeilingBytes(): number {
  const total = os.totalmem();
  const constrained = (
    process as NodeJS.Process & { constrainedMemory?: () => number | undefined }
  ).constrainedMemory?.();
  // Unconstrained Linux cgroups report a uint64 max. Ignore anything above the machine.
  if (
    typeof constrained === "number" &&
    Number.isFinite(constrained) &&
    constrained > 0 &&
    constrained <= total
  ) {
    return constrained;
  }
  return total;
}

function freeMemoryBytes(): number {
  const available = (
    process as NodeJS.Process & { availableMemory?: () => number | undefined }
  ).availableMemory?.();
  if (typeof available === "number" && Number.isFinite(available) && available >= 0) {
    return available;
  }
  return os.freemem();
}

/**
 * True when this process can store `incomingBytes` now and the renderer can
 * clone the whole list later, while leaving a reserve for the OS and the vault.
 */
export function statListFitsInFreeMemory(
  retainedBytes: number,
  incomingBytes: number,
  freeBytes: number,
  ceilingBytes: number,
): boolean {
  const preferred = Math.max(MIN_MEMORY_RESERVE_BYTES, Math.floor(ceilingBytes * 0.15));
  const reserve = ceilingBytes < preferred ? Math.floor(ceilingBytes * 0.25) : preferred;
  // Main process holds the list, and IPC clones that whole list into the renderer.
  const bothCopies = (retainedBytes + incomingBytes) * 2;
  return freeBytes >= reserve + bothCopies;
}

function canAppendStat(budget: StatBudget, relativePath: string, osPath: string): boolean {
  const incoming = statEntryBytes(relativePath, osPath);
  return statListFitsInFreeMemory(
    budget.retainedBytes,
    incoming,
    freeMemoryBytes(),
    memoryCeilingBytes(),
  );
}

export type DroppedPathKind = "file" | "directory" | "other";

/**
 * `lstat` one dropped path. Does not follow symlinks, walk a folder, or
 * resolve a relative path against this process's cwd.
 */
export async function classifyDroppedPath(input: unknown): Promise<DroppedPathKind> {
  if (typeof input !== "string") return "other";
  const trimmed = input.trim();
  if (!path.isAbsolute(trimmed)) return "other";
  try {
    const st = await fs.lstat(trimmed);
    if (st.isSymbolicLink()) return "other";
    if (st.isDirectory()) return "directory";
    if (st.isFile()) return "file";
    return "other";
  } catch {
    return "other";
  }
}

/**
 * List dropped files as path + size only. File bytes stay on disk.
 * Stops when the path list would crowd out the reserve, or when a directory
 * is deeper than `MAX_DEPTH`. Every item that cannot be imported is named
 * with why, so nothing is left out unseen: a folder that cannot be listed, a
 * file this user cannot read, a socket, pipe, or device, and a dropped link.
 * Links inside a dropped folder are skipped, never followed, as a new
 * vault's import does.
 */
export async function statDroppedImportPaths(
  inputPaths: unknown,
): Promise<DroppedImportStatResult> {
  const budget: StatBudget = {
    files: [],
    retainedBytes: 0,
    truncated: false,
    blocked: [],
    blockedCount: 0,
  };
  const unreadable: DroppedImportStatResult["unreadable"] = [];
  for (const raw of Array.isArray(inputPaths) ? inputPaths : []) {
    if (budget.truncated) break;
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const abs = path.resolve(trimmed);
    if (!path.isAbsolute(abs)) continue;
    const status = await walkDroppedStats(abs, path.basename(abs), 0, budget);
    if (typeof status === "object") unreadable.push({ osPath: abs, reason: status.unreadable });
  }
  return {
    files: budget.files,
    unreadable,
    blocked: budget.blocked,
    blockedCount: budget.blockedCount,
    truncated: budget.truncated,
  };
}

/** A dropped path whose own `lstat` failed answers why; the walk goes on. */
type WalkStatus = "ok" | "stop" | { unreadable: DroppedBlockReason };

async function walkDroppedStats(
  abs: string,
  relative: string,
  depth: number,
  budget: StatBudget,
): Promise<WalkStatus> {
  if (budget.truncated) return "stop";
  if (depth > MAX_DEPTH) {
    budget.truncated = true;
    return "ok";
  }
  if (skippedOnImport(path.basename(abs))) return "ok";

  let st;
  try {
    st = await fs.lstat(abs);
  } catch (error) {
    if (depth === 0) return { unreadable: blockReason(error) };
    block(budget, relative, blockReason(error));
    return "ok";
  }
  if (st.isSymbolicLink()) {
    if (depth === 0) block(budget, relative, "link");
    return "ok";
  }

  if (st.isDirectory()) {
    if (
      !statListFitsInFreeMemory(budget.retainedBytes, 0, freeMemoryBytes(), memoryCeilingBytes())
    ) {
      budget.truncated = true;
      return "stop";
    }
    let names: string[];
    try {
      names = await fs.readdir(abs);
    } catch (error) {
      block(budget, relative, blockReason(error));
      return "ok";
    }
    for (const name of names) {
      const status = await walkDroppedStats(
        path.join(abs, name),
        path.posix.join(relative, name),
        depth + 1,
        budget,
      );
      if (status === "stop") return status;
    }
    return "ok";
  }

  if (!st.isFile()) {
    block(budget, relative, "special");
    return "ok";
  }
  try {
    await fs.access(abs, fsConstants.R_OK);
  } catch (error) {
    block(budget, relative, blockReason(error));
    return "ok";
  }
  const relativePath = relative.replace(/\\/g, "/");
  if (!canAppendStat(budget, relativePath, abs)) {
    budget.truncated = true;
    return "stop";
  }
  budget.files.push({ relativePath, osPath: abs, size: st.size });
  budget.retainedBytes += statEntryBytes(relativePath, abs);
  return "ok";
}
