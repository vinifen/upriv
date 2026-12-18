/** A unit, the bytes it holds, and the decimals a size in it shows. */
type ByteUnit = readonly [name: string, size: number, decimals: number];

const FILE_UNITS: readonly ByteUnit[] = [
  ["kB", 1e3, 1],
  ["MB", 1e6, 1],
  ["GB", 1e9, 2],
  ["TB", 1e12, 2],
];

const MEMORY_UNITS: readonly ByteUnit[] = [
  ["MiB", 2 ** 20, 1],
  ["GiB", 2 ** 30, 2],
];

/**
 * `bytes` in the first unit whose rounded number stays under 1000 (1024 for
 * memory), so a size never reads as "1000.0 kB"; the last unit takes any
 * number.
 */
function inUnits(bytes: number, units: readonly ByteUnit[], next: number): string {
  for (const [index, [name, size, decimals]] of units.entries()) {
    const shown = (bytes / size).toFixed(decimals);
    if (Number(shown) < next || index === units.length - 1) return `${shown} ${name}`;
  }
  return `${bytes} B`;
}

function isSize(bytes: number | undefined): bytes is number {
  return bytes !== undefined && Number.isFinite(bytes) && bytes >= 0;
}

/**
 * A file or disk size in decimal units, as the systems' file managers show
 * it: bytes under 1 kB, then kB and MB with one decimal, GB and TB with two.
 * `—` for no size.
 */
export function formatBytes(bytes: number | undefined): string {
  if (!isSize(bytes)) return "—";
  if (bytes < 1000) return `${bytes} B`;
  return inUnits(bytes, FILE_UNITS, 1000);
}

/**
 * An amount of memory in binary units, as the Unlock effort names it: MiB
 * with one decimal below 1 GiB, then GiB with two. `—` for no amount.
 */
export function formatMemoryBytes(bytes: number | undefined): string {
  if (!isSize(bytes)) return "—";
  return inUnits(bytes, MEMORY_UNITS, 1024);
}
