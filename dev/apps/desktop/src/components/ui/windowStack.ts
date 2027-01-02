import { useEffect, useRef } from "react";

/** The open windows, in the order they opened: the last one is on top. */
const openWindows: symbol[] = [];

/**
 * Escape closes the window on top, and only that one. A window that cannot be
 * closed (no `onEscape`) still holds the ones under it. Menus and fields that
 * answer Escape stop it before it gets here.
 */
export function useWindowEscape(open: boolean, onEscape: (() => void) | null): void {
  const latest = useRef(onEscape);
  latest.current = onEscape;

  useEffect(() => {
    if (!open) return;
    const self = Symbol("window");
    openWindows.push(self);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && openWindows.at(-1) === self) latest.current?.();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      openWindows.splice(openWindows.indexOf(self), 1);
    };
  }, [open]);
}
