/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement, useState } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { FileManagerModal } from "../FileManagerModal";

vi.mock("@/i18n", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

/** A vault's row that opens its file manager, which stays mounted while it is hidden. */
function List() {
  const [open, setOpen] = useState(false);
  return createElement(
    "div",
    null,
    createElement("button", { onClick: () => setOpen(true) }, "Notes"),
    createElement("div", { role: "dialog" }, createElement("input", { "aria-label": "above" })),
    createElement(
      FileManagerModal,
      {
        open,
        title: "Files",
        keepMounted: true,
        onMinimize: () => setOpen(false),
        onDismiss: () => setOpen(false),
      } as Parameters<typeof FileManagerModal>[0],
      "tree",
    ),
  );
}

beforeAll(() => {
  // Reduced motion: the window hides in the same step.
  window.matchMedia = ((query: string) => ({
    matches: true,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});
afterEach(cleanup);

describe("FileManagerModal", () => {
  it("takes the focus from the row that opened it, each time it opens", () => {
    render(createElement(List));
    const row = screen.getByRole("button", { name: "Notes" });
    for (let time = 0; time < 2; time++) {
      row.focus();
      fireEvent.click(row);
      expect(document.activeElement).toBe(screen.getByRole("dialog", { name: "Files" }));
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      expect(screen.queryByRole("dialog", { name: "Files" })).toBeNull();
      expect(document.activeElement).not.toBe(row);
    }
  });

  it("leaves the focus in a window above it", () => {
    render(createElement(List));
    const field = screen.getByLabelText("above");
    field.focus();
    fireEvent.click(screen.getByRole("button", { name: "Notes" }));
    expect(document.activeElement).toBe(field);
  });

  it("keeps Tab inside, off the list it covers", () => {
    render(createElement(List));
    fireEvent.click(screen.getByRole("button", { name: "Notes" }));
    const panel = screen.getByRole("dialog", { name: "Files" });
    const [first, last] = [/minimize/, /dismiss/].map((name) =>
      screen.getByRole("button", { name }),
    );
    fireEvent.keyDown(panel, { key: "Tab" });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);
    fireEvent.keyDown(last, { key: "Tab" });
    expect(document.activeElement).toBe(first);
  });
});
