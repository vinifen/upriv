/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ROW_ROLE_GUARD_MS } from "@upriv/shared";
import { ContextMenu, type ContextMenuItem } from "../ContextMenu";
import { DropdownMenu, type DropdownMenuItem } from "../DropdownMenu";

vi.mock("@/i18n", () => ({
  useTranslation: () => ({ t: (key: string) => key, locale: "en" }),
}));

const MORE = "app.menu.more";

/** The rows of the open menu, top to bottom. */
function rows(): (string | null)[] {
  return screen.getAllByRole("menuitem", { hidden: true }).map((row) => row.textContent);
}

function press(label: string) {
  const row = screen.getByText(label).closest("button");
  if (!row) throw new Error(`no row ${label}`);
  fireEvent.click(row);
}

const dropdown = (items: DropdownMenuItem[]) =>
  createElement(DropdownMenu, {
    label: "Folder 2",
    trigger: createElement("button", { type: "button", className: "trigger" }, "Options"),
    items,
  });

function openDropdown(items: DropdownMenuItem[]): HTMLElement {
  render(dropdown(items));
  const trigger = screen.getByText("Options");
  fireEvent.click(trigger);
  return trigger;
}

function openContextMenu(items: ContextMenuItem[]) {
  const onClose = vi.fn();
  render(createElement(ContextMenu, { x: 10, y: 10, title: "Explorer", items, onClose }));
  return onClose;
}

beforeAll(() => {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  // jsdom lays nothing out: without a box in the viewport, the menu reads its
  // trigger as scrolled away and closes.
  HTMLElement.prototype.getBoundingClientRect = () =>
    ({ top: 100, left: 100, right: 200, bottom: 130, width: 100, height: 30 }) as DOMRect;
});
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("More options in a menu", () => {
  it("comes last, and puts what waits under it in its place with the menu open", () => {
    const trigger = openDropdown([
      { id: "edit", label: "Edit" },
      { id: "copy", label: "Copy path", more: true, disabled: true, description: "In use" },
      { id: "delete", label: "Delete", more: true },
    ]);
    expect(rows()).toEqual(["Edit", MORE]);

    press(MORE);
    expect(rows()).toEqual(["Edit", "Copy pathIn use", "Delete"]);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    // The first of them that can be chosen takes the focus the row held.
    expect(document.activeElement?.textContent).toBe("Delete");
  });

  it("holds an entry that cannot be chosen now, wherever it is listed", () => {
    openDropdown([
      { id: "up", label: "Move up" },
      { id: "down", label: "Move down", disabled: true },
      { id: "edit", label: "Edit" },
    ]);
    expect(rows()).toEqual(["Move up", "Edit", MORE]);
    press(MORE);
    expect(rows()).toEqual(["Move up", "Edit", "Move down"]);
    expect(screen.getByText("Move down").closest("button")?.disabled).toBe(true);
  });

  it("keeps each entry in its place while the menu is open, and reads them again next time", () => {
    const { rerender } = render(
      dropdown([
        { id: "edit", label: "Edit" },
        { id: "export", label: "Export", disabled: true },
      ]),
    );
    const trigger = screen.getByText("Options");
    fireEvent.click(trigger);
    rerender(
      dropdown([
        { id: "edit", label: "Edit", disabled: true },
        { id: "export", label: "Export" },
      ]),
    );
    expect(rows()).toEqual(["Edit", MORE]);

    fireEvent.click(trigger);
    fireEvent.click(trigger);
    expect(rows()).toEqual(["Export", MORE]);
  });

  it("ignores the second half of a double press, then takes the next one", () => {
    const onSelect = vi.fn();
    const trigger = openDropdown([
      { id: "edit", label: "Edit" },
      { id: "delete", label: "Delete", more: true, onSelect },
    ]);
    press(MORE);
    press("Delete");
    expect(onSelect).not.toHaveBeenCalled();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");

    vi.setSystemTime(Date.now() + ROW_ROLE_GUARD_MS);
    press("Delete");
    expect(onSelect).toHaveBeenCalledOnce();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  });

  it("starts closed each time the menu opens", () => {
    const trigger = openDropdown([
      { id: "edit", label: "Edit" },
      { id: "delete", label: "Delete", more: true },
    ]);
    press(MORE);
    fireEvent.click(trigger);
    fireEvent.click(trigger);
    expect(rows()).toEqual(["Edit", MORE]);
  });

  it("is not there when nothing waits, or when nothing else would show", () => {
    openDropdown([{ id: "edit", label: "Edit" }]);
    expect(rows()).toEqual(["Edit"]);
    cleanup();

    const onSelect = vi.fn();
    openDropdown([{ id: "delete", label: "Delete", more: true, onSelect }]);
    expect(rows()).toEqual(["Delete"]);
    press("Delete");
    expect(onSelect).toHaveBeenCalledOnce();
  });
});

describe("a right-click menu", () => {
  it("stays open on More options, and closes on what is chosen under it", () => {
    const onSelect = vi.fn();
    const onClose = openContextMenu([
      { id: "new", label: "New file", icon: "add", onSelect: () => {} },
      { id: "refresh", label: "Refresh", icon: "refresh", more: true, onSelect },
    ]);
    expect(rows()).toEqual(["New file", MORE]);
    press(MORE);
    expect(onClose).not.toHaveBeenCalled();
    expect(rows()).toEqual(["New file", "Refresh"]);

    vi.setSystemTime(Date.now() + ROW_ROLE_GUARD_MS);
    press("Refresh");
    expect(onClose).toHaveBeenCalledOnce();
    expect(onSelect).toHaveBeenCalledOnce();
  });

  it("closes on Escape on a row that keeps its keys, with the focus on its button", () => {
    const onKeyDown = (event: React.KeyboardEvent) => event.stopPropagation();
    render(createElement("div", { onKeyDown }, dropdown([{ id: "edit", label: "Edit" }])));
    const trigger = screen.getByText("Options");
    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    fireEvent.keyDown(trigger, { key: "Escape" });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  });

  it("closes alone on Escape: the window behind it never gets the key", () => {
    const behind = vi.fn();
    window.addEventListener("keydown", behind);
    try {
      const onClose = openContextMenu([
        { id: "new", label: "New file", icon: "add", onSelect: () => {} },
      ]);
      fireEvent.keyDown(document.body, { key: "Escape" });
      expect(onClose).toHaveBeenCalledOnce();
      expect(behind).not.toHaveBeenCalled();
      fireEvent.keyDown(document.body, { key: "a" });
      expect(behind).toHaveBeenCalledOnce();
    } finally {
      window.removeEventListener("keydown", behind);
    }
  });
});
