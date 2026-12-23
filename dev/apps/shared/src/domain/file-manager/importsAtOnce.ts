/**
 * Files of a batch a computer sends to core at once, each by its path. Core
 * reads and writes only a few of them at a time; the others wait there to be
 * put on the disk together, which takes a slow drive about as long as one.
 */
const PATHS_AT_ONCE = 64;

/**
 * Files of a batch a computer sends to core at once when the app reads their
 * bytes itself. Each holds up to `VAULT_FS_INLINE_CHUNK_BYTES` in RAM.
 */
const BYTES_AT_ONCE = 4;

/** How many files of a batch a computer sends to core at once. */
export function desktopImportsAtOnce(files: readonly { osPath?: string }[]): number {
  return files.every((file) => file.osPath) ? PATHS_AT_ONCE : BYTES_AT_ONCE;
}

/**
 * How many files of a batch a phone with `cores` logical processors sends to
 * core at once: as many as its import lane has threads. The phone opens each
 * document before core reads it, and to open one of the cloud may download
 * it, so none is opened ahead of its turn.
 */
export function phoneImportsAtOnce(cores: number): number {
  return Math.min(2, Math.max(1, cores - 1));
}
