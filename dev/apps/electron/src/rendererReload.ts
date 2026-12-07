/**
 * The window's page loads again when its renderer process dies, so the window
 * does not stay blank and auto-close keeps running. A page that dies again
 * within `RENDERER_RELOAD_GUARD_MS` of the last automatic reload stays as it
 * is, so a page that cannot start does not loop.
 */
export const RENDERER_RELOAD_GUARD_MS = 60_000;

export interface RendererGone {
  /** `render-process-gone`'s `details.reason`. */
  reason: string;
  /** Upriv is quitting: the window goes with it. */
  quitting: boolean;
  now: number;
  /** When the last automatic reload ran, or `null` when none ran. */
  lastReloadAt: number | null;
}

export function shouldReloadRenderer({
  reason,
  quitting,
  now,
  lastReloadAt,
}: RendererGone): boolean {
  if (quitting || reason === "clean-exit") return false;
  return lastReloadAt === null || now - lastReloadAt >= RENDERER_RELOAD_GUARD_MS;
}
