import { useFolderDrag, type DragPane, type FolderPosition } from "@upriv/shared/react";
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

/**
 * The moves of one list, whose moved card scrolls into sight, and whose pane
 * scrolls while a card is dragged near its edge.
 */
export function useRowDrag() {
  return useFolderDrag<HTMLLIElement>(
    (node, report) => {
      const { top, bottom } = node.getBoundingClientRect();
      report(top, bottom);
    },
    (node) => {
      const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      node.scrollIntoView?.({ block: "nearest", behavior: reduce ? "auto" : "smooth" });
    },
    paneOf,
  );
}

/** Drags a choice to another place; the up and down keys move it one place. */
export function FolderGrip({
  drag,
  position,
  disabled = false,
}: {
  drag: ReturnType<typeof useRowDrag>;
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
