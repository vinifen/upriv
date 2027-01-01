import { useEffect, useRef } from "react";
import { scrollIntoSight } from "@/lib/scrollIntoSight";

/**
 * When `active` turns true, scrolls the element fully into view and focuses its
 * first input. Focus uses `preventScroll` so the whole block (e.g. input plus
 * confirm buttons) lands in view, not just the input.
 */
export function useRevealWhen<T extends HTMLElement>(active: boolean) {
  const ref = useRef<T | null>(null);

  useEffect(() => {
    if (!active) return;
    const el = ref.current;
    if (!el) return;
    scrollIntoSight(el);
    el.querySelector<HTMLInputElement>("input:not([disabled])")?.focus({ preventScroll: true });
  }, [active]);

  return ref;
}
