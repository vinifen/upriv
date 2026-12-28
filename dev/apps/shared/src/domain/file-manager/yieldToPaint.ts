/** How long a window that paints no frame (minimized, or out of sight) holds the work. */
const PAINT_WAIT_MAX_MS = 100;

/** Let the explorer paint pending rows before the next synchronous plan or RPC. */
export function yieldToPaint(): Promise<void> {
  return new Promise((resolve) => {
    const host = globalThis as {
      requestAnimationFrame?: (cb: () => void) => number;
      setTimeout?: (cb: () => void, ms: number) => unknown;
    };
    const frames = typeof host.requestAnimationFrame === "function";
    if (frames) host.requestAnimationFrame?.(() => resolve());
    if (typeof host.setTimeout === "function") {
      host.setTimeout(() => resolve(), frames ? PAINT_WAIT_MAX_MS : 0);
    } else if (!frames) {
      resolve();
    }
  });
}
