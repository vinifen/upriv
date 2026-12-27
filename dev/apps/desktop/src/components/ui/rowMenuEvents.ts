import type { MouseEvent } from "react";

/** The right button presses the row's menu button: it opens the menu, and the next press closes it. */
function pressRowMenu(event: MouseEvent<HTMLElement>) {
  const row = event.currentTarget;
  const target = event.target;
  // Popovers bubble through React portals. Text fields keep their native menu.
  if (event.defaultPrevented || !(target instanceof Element) || !row.contains(target)) return;
  if (target.closest('input:not([type="checkbox"]), textarea, select, [contenteditable], a[href]'))
    return;

  const trigger = row.querySelector<HTMLButtonElement>("button[data-row-menu-trigger]");
  if (!trigger || trigger.disabled) return;
  event.preventDefault();
  event.stopPropagation();
  trigger.focus({ preventScroll: true });
  trigger.click();
}

export const rowMenuEvents = { onContextMenu: pressRowMenu };
