/**
 * How long Quit now waits for its Don't ask again to save before it quits
 * anyway. A daemon that is not stuck answers at once; one that is must not
 * hold a quit the person asked to be fast.
 */
export const QUIT_NOW_SAVE_WAIT_MS = 3_000;

/**
 * Saves the setting a confirmed Quit now turns off (`save` resolves whether it
 * saved), then quits, whatever the save did: a save that fails or takes longer
 * than `waitMs` leaves the setting on, so the next Quit now asks again.
 * Resolves true when it saved.
 */
export async function saveThenQuit(
  save: () => Promise<boolean>,
  quit: () => void,
  waitMs: number = QUIT_NOW_SAVE_WAIT_MS,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waited = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), waitMs);
  });
  try {
    return await Promise.race([save().catch(() => false), waited]);
  } finally {
    clearTimeout(timer);
    quit();
  }
}
