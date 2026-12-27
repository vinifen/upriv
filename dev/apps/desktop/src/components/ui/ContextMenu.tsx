import { type MouseEvent, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Icon, type IconName } from "@/components/icons";
import { placeAnchoredMenu } from "@upriv/shared";
import { useMoreOptions } from "@upriv/shared/react";
import { MenuPanelHeader } from "./MenuPanelHeader";
import { menuItemClass, menuPanelClass } from "./menuStyles";
import { MoreOptionsRow } from "./MoreOptions";

export interface ContextMenuItem {
  id: string;
  label: string;
  icon: IconName;
  onSelect: () => void;
  danger?: boolean;
  /** Not used every day: it waits under the menu's last row, More options. */
  more?: boolean;
}

interface ContextMenuProps {
  /** Pointer position (client coordinates) where the menu opens. */
  x: number;
  y: number;
  title: string;
  items: ContextMenuItem[];
  onClose: () => void;
}

/**
 * Right-click menu at the pointer; the next right click closes it. Selecting
 * an item closes the menu first; its More options row only shows the items
 * that wait under it.
 */
export function ContextMenu({ x, y, title, items, onClose }: ContextMenuProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const [placed, setPlaced] = useState<{ left: number; top: number } | null>(null);
  const more = useMoreOptions(items);

  useLayoutEffect(() => {
    const el = panelRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const pad = 8;
    const spaceRight = window.innerWidth - pad - x;
    const next = placeAnchoredMenu({
      anchor: { x, y, width: 1, height: 1 },
      panelWidth: rect.width,
      panelHeight: rect.height,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      padding: { top: pad, right: pad, bottom: pad, left: pad },
      gap: 0,
      align: spaceRight < rect.width ? "right" : "left",
    });
    setPlaced({ left: next.left, top: next.top });
  }, [x, y, more.rows.length, more.waiting, title]);

  // Escape closes the menu alone: the row and the window under it never see it.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      onClose();
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [onClose]);

  // The menu opens under the pointer, so a second right click lands on the
  // menu itself as often as beside it.
  const closeOnRightClick = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    onClose();
  };

  return createPortal(
    <>
      <div className="fixed inset-0 z-[120]" onClick={onClose} onContextMenu={closeOnRightClick} />
      <div
        ref={panelRef}
        className={[menuPanelClass, "fixed z-[121] w-max min-w-[12rem] max-w-[15rem] py-1"].join(
          " ",
        )}
        style={{
          left: placed?.left ?? x,
          top: placed?.top ?? y,
          visibility: placed ? "visible" : "hidden",
        }}
        role="menu"
        aria-label={title}
        onContextMenu={closeOnRightClick}
      >
        <MenuPanelHeader title={title} onClose={onClose} />
        {more.rows.map((item) => (
          <button
            key={item.id}
            type="button"
            role="menuitem"
            autoFocus={item.id === more.focusId}
            className={[menuItemClass, item.danger ? "!text-on-error-container" : ""].join(" ")}
            style={item.danger ? { color: "var(--on-error-container)" } : undefined}
            onClick={() =>
              more.press(() => {
                onClose();
                item.onSelect();
              })
            }
          >
            <Icon
              name={item.icon}
              size={16}
              className="shrink-0"
              style={
                item.danger
                  ? { color: "var(--on-error-container)" }
                  : { color: "var(--on-surface-variant)" }
              }
            />
            <span className="min-w-0 truncate">{item.label}</span>
          </button>
        ))}
        {more.waiting ? <MoreOptionsRow iconSize={16} onShow={more.show} /> : null}
      </div>
    </>,
    document.body,
  );
}
