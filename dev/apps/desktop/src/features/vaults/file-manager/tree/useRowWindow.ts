import { useEffect, useLayoutEffect, useState, type RefObject } from "react";
import { ROW_HEIGHT_ESTIMATE_PX, rowWindow, type RowWindow } from "../lib/rowWindow";

/** The view's height before the explorer is laid out (a test, or the first paint). */
const UNMEASURED_VIEW_PX = 1000;

/**
 * Which of `count` explorer rows to draw for the scroller `scrollRef`: its
 * scroll and height are followed, and the row height is the shortest drawn row
 * (`data-tree-row`), measured again when the rows change, so a taller rename
 * row never stretches the others.
 */
export function useRowWindow(scrollRef: RefObject<HTMLElement | null>, count: number): RowWindow {
  const [view, setView] = useState({ scrollTop: 0, height: 0 });
  const [rowHeight, setRowHeight] = useState(ROW_HEIGHT_ESTIMATE_PX);

  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const read = () =>
      setView((prev) =>
        prev.scrollTop === scroller.scrollTop && prev.height === scroller.clientHeight
          ? prev
          : { scrollTop: scroller.scrollTop, height: scroller.clientHeight },
      );
    read();
    scroller.addEventListener("scroll", read, { passive: true });
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(read) : null;
    observer?.observe(scroller);
    return () => {
      scroller.removeEventListener("scroll", read);
      observer?.disconnect();
    };
  }, [scrollRef]);

  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    let shortest = Infinity;
    scroller.querySelectorAll<HTMLElement>("[data-tree-row]").forEach((row) => {
      if (row.offsetHeight > 0) shortest = Math.min(shortest, row.offsetHeight);
    });
    if (Number.isFinite(shortest)) setRowHeight((prev) => (prev === shortest ? prev : shortest));
  }, [scrollRef, count]);

  return rowWindow(count, rowHeight, view.scrollTop, view.height || UNMEASURED_VIEW_PX);
}
