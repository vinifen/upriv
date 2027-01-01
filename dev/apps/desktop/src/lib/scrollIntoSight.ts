/** Scrolls until `element` shows whole, only as far as it must. */
export function scrollIntoSight(element: HTMLElement) {
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  element.scrollIntoView?.({ block: "nearest", behavior: reduce ? "auto" : "smooth" });
}
