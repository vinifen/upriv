import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { coverToasts, useCoverToasts } from "./coverToasts";
import { scheduleTimeout } from "./schedule";

export const TOAST_DEFAULT_MS = 5000;

/** One visible toast. `id` changes on every `show`, so the progress line restarts. */
export interface ToastState {
  message: string;
  /** Auto-dismiss delay. `0` = stays until dismissed (no progress line). */
  durationMs: number;
  id: number;
}

/**
 * The toast of one screen. None shows over the cover with the icon: one that
 * comes while it is up waits for it to go, with its whole time, and so does
 * one it cut short that nobody read yet, or that is a `notice`. Any other
 * goes with what it was about.
 */
export function useToast(defaultMs = TOAST_DEFAULT_MS, { notice = false } = {}) {
  /** Names this toast in the line of the ones that wait. */
  const [owner] = useState(() => ({}));
  const [own, setOwn] = useState<{ toast: ToastState; shownAt: number } | null>(null);
  const { covered, waiting } = useCoverToasts();
  const idRef = useRef(0);

  const waited = waiting[0]?.owner === owner ? waiting[0].toast : null;
  const toast = covered ? null : (own?.toast ?? waited);
  const shownRef = useRef(toast);
  shownRef.current = toast;

  const close = useCallback((gone: ToastState) => {
    setOwn((current) => (current?.toast === gone ? null : current));
    coverToasts.drop(gone);
  }, []);

  const dismiss = useCallback(() => {
    if (shownRef.current) close(shownRef.current);
  }, [close]);

  const show = useCallback(
    (message: string, durationMs = defaultMs) => {
      idRef.current += 1;
      const toast = { message, durationMs: Math.max(0, durationMs), id: idRef.current };
      if (coverToasts.read().covered) {
        coverToasts.wait({ owner, toast, notice, shownAt: null });
        return;
      }
      shownRef.current = toast;
      setOwn({ toast, shownAt: Date.now() });
    },
    [defaultMs, notice, owner],
  );

  useLayoutEffect(() => {
    if (!covered || !own) return;
    setOwn(null);
    coverToasts.wait({ owner, notice, ...own });
  }, [covered, notice, own, owner]);

  // Start the dismiss clock after paint, with the progress line. A timer
  // started inside `show` runs while React is still rendering, so the toast
  // disappears before the bar finishes.
  useEffect(() => {
    if (!toast || toast.durationMs <= 0) return;
    return scheduleTimeout(() => close(toast), toast.durationMs);
  }, [close, toast]);

  useEffect(() => () => coverToasts.dropOf(owner), [owner]);

  return { toast, show, dismiss };
}
