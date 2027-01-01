import { useFolderDrag, type DragPane, type FolderPosition } from "@upriv/shared/react";
import type { CSSProperties } from "react";
import { VaultDragHandle } from "@/features/vaults/list/row/VaultDragHandle";

/** Where a grip sits: just inside its card's border, with the same room around it in a short card. */
const GRIP_CLASS = "-mx-1.5 -my-1 w-6 shrink-0";

/** The pane `card` scrolls in: a window's body, or the page. */
function paneOf(card: HTMLElement): DragPane {
  let pane = card.parentElement;
  while (
    pane &&
    !(pane.scrollHeight > pane.clientHeight && /auto|scroll/.test(getComputedStyle(pane).overflowY))
  ) {
    pane = pane.parentElement;
  }
  const scroller = pane ?? document.documentElement;
  return {
    measure: (report) => {
      const { top, bottom } = scroller.getBoundingClientRect();
      report(Math.max(0, top), Math.min(window.innerHeight, bottom));
    },
    scrollBy: (by) => {
      scroller.scrollTop += by;
    },
  };
}

function measure(card: HTMLLIElement, report: (top: number, bottom: number) => void) {
  const { top, bottom } = card.getBoundingClientRect();
  report(top, bottom);
}

function reveal(card: HTMLLIElement) {
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  card.scrollIntoView?.({ block: "nearest", behavior: reduce ? "auto" : "smooth" });
}

type RowDrag = ReturnType<typeof useRowDrag>;

/**
 * The moves of one list, whose moved card scrolls into sight, and whose pane
 * scrolls while a card is dragged near its edge.
 */
export function useRowDrag() {
  return useFolderDrag<HTMLLIElement>(measure, reveal, paneOf);
}

/** What the card at `place` wears while a drag is over it, and for a moment after it moved. */
export function rowDragStyle(drag: RowDrag, place: number | null): CSSProperties | undefined {
  if (place === null) return undefined;
  if (drag.target === place) return { outline: "2px solid var(--accent)" };
  if (drag.moved !== place) return undefined;
  return { backgroundColor: "color-mix(in srgb, var(--accent) 18%, var(--surface-container))" };
}

/** Drags a choice to another place; the up and down keys move it one place. */
export function FolderGrip({
  drag,
  position,
  disabled = false,
}: {
  drag: RowDrag;
  position: FolderPosition;
  disabled?: boolean;
}) {
  if (position.count < 2) return null;
  return (
    <div
      className={GRIP_CLASS}
      onKeyDown={(event) => {
        if (disabled || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
        event.preventDefault();
        event.stopPropagation();
        drag.step(position, event.key === "ArrowUp" ? -1 : 1);
      }}
    >
      <VaultDragHandle
        className="h-9 w-full rounded-sm"
        iconSize={16}
        disabled={disabled}
        dropKey={String(position.place)}
        onPointerDragStart={drag.start}
        onPointerDragMove={drag.hover}
        onPointerDragEnd={(_, y) => drag.end(y, position)}
        onPointerDragCancel={drag.cancel}
      />
    </div>
  );
}

/** The room of a grip on a card that has none, so its mark lines up with the other cards'. */
export function GripRoom({ count }: { count: number }) {
  return count < 2 ? null : <span aria-hidden className={GRIP_CLASS} />;
}
