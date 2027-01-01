/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement, useState } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  APP_BACKUP_LIST,
  APP_UNLOCKED_LIST,
  type AppBackupChoice,
  type AppUnlockedChoice,
  type Choice,
  type DeviceGroups,
  type FolderNameStatus,
  type FolderState,
  type HereDevice,
  type NameOf,
} from "@upriv/shared";
import { DeviceNamesProvider, type FolderListSession } from "@upriv/shared/react";
import { pressMoreOptions } from "@/lib/tests/pressMoreOptions";
import { FolderList, type FolderListProps } from "../FolderList";
import { DeviceHeading } from "../DeviceName";
import { RowEditor } from "../RowEditor";

vi.mock("@/i18n", () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string | number>) =>
      params ? `${key} ${Object.values(params).join(" ")}` : key,
    locale: "en",
  }),
}));

const HERE: HereDevice = { id: "a".repeat(32), system: "linux" };
/** Another device; its name ends in the start of its ID, `bbbbb`. */
const DESK = "b".repeat(32);
/** A phone; its name ends in `ccccc`. */
const PHONE = "c".repeat(32);

/** This device keeps two backup rows above the default folder. */
const HERE_ONLY: DeviceGroups<AppBackupChoice> = {
  [HERE.id]: {
    system: "linux",
    order: [1, 2, "default"],
    next_number: 3,
    rows: [
      { number: 1, name: "First", path: "/media/first" },
      { number: 2, name: "Second", path: "/media/second" },
    ],
  },
};

const WITH_OTHERS: DeviceGroups<AppBackupChoice> = {
  ...HERE_ONLY,
  [DESK]: {
    system: "windows",
    order: [1, "default"],
    next_number: 2,
    rows: [{ number: 1, name: "Drive", path: "D:\\Backups" }],
  },
  [PHONE]: {
    system: "android",
    order: ["default", 1],
    next_number: 2,
    rows: [
      {
        number: 1,
        name: "Card",
        path: "content://com.android.externalstorage.documents/tree/1234-5678%3AUpriv",
      },
    ],
  },
};

const CHECK_AGAIN = "folder_list.action.check_again";
const NO_CHECK = { hint: null, check: null };
const MISSING = (): FolderState => "missing";

/** The choice of this run as a window gives it, with what the cards ask of it. */
function sessionOf(
  over: Partial<Pick<FolderListSession<AppBackupChoice>, "chosen" | "pending" | "triedFirst">> = {},
) {
  return {
    chosen: null,
    pending: null,
    triedFirst: null,
    failed: false,
    choose: vi.fn<(choice: Choice<AppBackupChoice>) => void>(),
    release: vi.fn(),
    led: vi.fn(),
    moved: vi.fn(),
    ...over,
  };
}

/** The list as a window holds it: every change is the next draft. */
function Harness({
  initial,
  ...props
}: { initial: DeviceGroups<AppBackupChoice> } & Partial<FolderListProps<AppBackupChoice>>) {
  const [groups, setGroups] = useState(initial);
  return createElement(FolderList<AppBackupChoice>, {
    label: "Backups",
    policy: APP_BACKUP_LIST,
    groups,
    saved: initial,
    here: HERE,
    fixed: [{ choice: "default", title: "Data folder" }],
    pickFolder: async () => null,
    onChange: setGroups,
    ...props,
  });
}

/** This device's cards, top to bottom. */
function cards(): HTMLElement[] {
  return within(screen.getByRole("list", { name: "Backups" })).getAllByRole("listitem");
}

/** The card of a choice of this device, by its label. */
function card(label: string): HTMLElement {
  const element = cards().find((item) => within(item).queryByText(label));
  if (!element) throw new Error(`no card for ${label}`);
  return element;
}

/** The labels of this device's choices that have a place, in their order. */
function order(): string[] {
  const titles = ["First", "Second", "Data folder", "folder_list.row.unnamed 1"];
  const placed = cards().filter((item) => within(item).queryByText(/^folder_list\.position/));
  placed.forEach((item, index) =>
    expect(within(item).getByText(`folder_list.position ${index + 1}`)).toBeDefined(),
  );
  return placed.map((item) => titles.find((title) => within(item).queryByText(title)) ?? "?");
}

/** Use always on a card, named by what it does to which folder, then why it waits. */
function alwaysButton(label: string, reason = ""): HTMLButtonElement {
  return within(card(label)).getByRole("button", {
    name: `folder_list.action.use_always: ${label}${reason}`,
  });
}

/** The empty room a card keeps where the others have Use always. */
const alwaysRooms = (element: HTMLElement) => element.querySelectorAll("span.w-9[aria-hidden]");

/**
 * Opens the ⋯ menu of the row labelled `label` and returns that menu. By its
 * id: a menu that just closed still fades out, and the popover stays hidden
 * until a real layout positions it, so its items are found by text.
 */
function openMenu(label: string): HTMLElement {
  const trigger = screen.getByRole("button", { name: `action.row_options ${label}` });
  fireEvent.click(trigger);
  const menu = document.getElementById(trigger.getAttribute("aria-controls") ?? "");
  if (!menu) throw new Error(`no menu for ${label}`);
  return menu;
}

/** An item of an open menu, by its label. */
function item(menu: HTMLElement, label: string): HTMLButtonElement {
  const button = within(menu).getByText(label).closest("button");
  if (!(button instanceof HTMLButtonElement)) throw new Error(`no item ${label}`);
  return button;
}

/** Chooses `action` in the ⋯ menu of the row labelled `label`. */
function choose(label: string, action: string) {
  fireEvent.click(item(openMenu(label), action));
}

/** The same for an `action` under that menu's More options. */
function chooseMore(label: string, action: string) {
  const menu = openMenu(label);
  pressMoreOptions(menu);
  fireEvent.click(item(menu, action));
}

/** The entries of an open menu, top to bottom. */
function entries(menu: HTMLElement): string[] {
  return [...menu.querySelectorAll("[role^=menuitem]")].map((entry) => entry.textContent ?? "");
}

beforeAll(() => {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});

afterEach(cleanup);

describe("FolderList", () => {
  it("is one ordered list, the default folder in its place like the others", () => {
    render(createElement(Harness, { initial: HERE_ONLY }));
    expect(order()).toEqual(["First", "Second", "Data folder"]);
    expect(screen.queryByRole("radio")).toBeNull();
  });

  it("marks the folder in use, wherever it is in the order", () => {
    render(createElement(Harness, { initial: HERE_ONLY, used: 2 }));
    expect(within(card("Second")).getByText("folder_list.badge.in_use")).toBeDefined();
    expect(screen.getAllByText("folder_list.badge.in_use")).toHaveLength(1);
    cleanup();
    render(
      createElement(Harness, {
        initial: HERE_ONLY,
        used: "default",
        usedBadge: "next_unlock",
      }),
    );
    expect(within(card("Data folder")).getByText("folder_list.badge.next_unlock")).toBeDefined();
  });

  it("keeps the badge on the saved folder in use, never on a path just typed", () => {
    render(createElement(Harness, { initial: HERE_ONLY, used: 1, leads: 3 }));
    fireEvent.click(screen.getByRole("button", { name: "folder_list.action.add" }));
    const added = card("folder_list.row.unnamed 1");
    fireEvent.change(within(added).getByLabelText("folder_list.field.path"), {
      target: { value: "/media/new" },
    });
    expect(within(added).queryByText("folder_list.badge.in_use")).toBeNull();
    expect(within(added).getByText("folder_list.badge.unsaved")).toBeDefined();
    // Save leads to the new row, so it wears the accent border.
    expect(added.classList.contains("border-[var(--accent)]")).toBe(true);
    expect(within(card("First")).getByText("folder_list.badge.in_use")).toBeDefined();

    choose("First", "folder_list.action.edit");
    fireEvent.change(within(card("First")).getByLabelText("folder_list.field.path"), {
      target: { value: "/media/other" },
    });
    expect(screen.queryByText("folder_list.badge.in_use")).toBeNull();
  });

  it("opens the same path menu on right-click without selecting the row", () => {
    const session = sessionOf();
    render(createElement(Harness, { initial: HERE_ONLY, session }));
    expect(fireEvent.contextMenu(screen.getByText("/media/second"))).toBe(false);
    expect(session.choose).not.toHaveBeenCalled();
    const trigger = screen.getByRole("button", { name: "action.row_options Second" });
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    const menu = document.getElementById(trigger.getAttribute("aria-controls")!)!;
    fireEvent.click(item(menu, "folder_list.action.edit"));
    const field = within(card("Second")).getByLabelText("folder_list.field.name");
    expect(fireEvent.contextMenu(field)).toBe(true);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  });

  it("chooses any card for this run without reordering the list", () => {
    const session = sessionOf();
    render(createElement(Harness, { initial: HERE_ONLY, session }));
    fireEvent.click(screen.getByText("/media/second"));
    fireEvent.click(screen.getByText("Data folder"));
    choose("First", "folder_list.action.use_this_time");
    expect(session.choose.mock.calls).toEqual([[2], ["default"], [1]]);
    expect(order()).toEqual(["First", "Second", "Data folder"]);
  });

  it("keeps its cards open to a choice after folders are added, removed, and edited", () => {
    const session = sessionOf();
    render(createElement(Harness, { initial: HERE_ONLY, session }));
    chooseMore("First", "folder_list.action.remove");
    fireEvent.click(screen.getByRole("button", { name: "folder_list.action.add" }));
    fireEvent.change(within(cards()[0]).getByLabelText("folder_list.field.path"), {
      target: { value: "/media/new" },
    });
    fireEvent.click(screen.getByText("/media/new"));
    fireEvent.click(screen.getByText("/media/second"));
    expect(session.choose.mock.calls).toEqual([[3], [2]]);
  });

  it("marks the card chosen for this run, which its menu gives up", () => {
    const session = sessionOf({ chosen: "default", pending: "default" });
    render(createElement(Harness, { initial: HERE_ONLY, used: 1, session }));
    const chosen = within(card("Data folder"));
    expect(chosen.getByText("folder_list.session_only")).toBeDefined();
    expect(chosen.getByText("folder_list.badge.unsaved")).toBeDefined();
    fireEvent.click(screen.getByText("Data folder"));
    expect(session.choose).not.toHaveBeenCalled();
    choose("Data folder", "folder_list.action.not_this_time");
    expect(session.release).toHaveBeenCalledOnce();
    // The first card takes the list back to its order.
    fireEvent.click(screen.getByText("First"));
    expect(session.choose).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("offers nothing on the card in use, nor on a first one the order already tries", () => {
    const session = sessionOf({ triedFirst: 1 });
    render(createElement(Harness, { initial: HERE_ONLY, used: 2, session }));
    for (const name of ["First", "Second"]) {
      fireEvent.click(screen.getByText(name));
      const menu = openMenu(name);
      pressMoreOptions(menu);
      expect(entries(menu)).not.toContain("folder_list.action.use_this_time");
      expect(entries(menu)).not.toContain("folder_list.action.not_this_time");
    }
    expect(session.choose).not.toHaveBeenCalled();
  });

  it("shows on hover what a press on a card does, or why it cannot", () => {
    render(
      createElement(Harness, {
        initial: HERE_ONLY,
        used: 1,
        session: sessionOf(),
        chooseBlocked: (choice) => (choice === "default" ? "It does not answer" : null),
      }),
    );
    const hint = (name: string) =>
      card(name).querySelector<HTMLElement>("button[aria-pressed]")?.title;
    expect(hint("Second")).toBe("folder_list.action.use_this_time");
    expect(hint("Data folder")).toBe("It does not answer");
    expect(hint("First")).toBe("");
  });

  it("says why a card cannot be chosen", () => {
    const session = sessionOf();
    render(
      createElement(Harness, {
        initial: HERE_ONLY,
        session,
        chooseBlocked: (choice) => (choice === "default" ? "It does not answer" : null),
      }),
    );
    fireEvent.click(screen.getByText("Data folder"));
    const menu = openMenu("Data folder");
    pressMoreOptions(menu);
    const entry = item(menu, "folder_list.action.use_this_time");
    expect(entry.disabled).toBe(true);
    expect(entry.textContent).toContain("It does not answer");

    choose("Second", "folder_list.action.edit");
    fireEvent.change(within(card("Second")).getByLabelText("folder_list.field.path"), {
      target: { value: "relative" },
    });
    expect(within(card("Second")).getByRole("alert").textContent).toBeTruthy();
    fireEvent.click(screen.getByText("relative"));

    chooseMore("First", "folder_list.action.remove");
    expect(screen.getByText("folder_list.row.removed")).toBeDefined();
    fireEvent.click(screen.getByText("First"));
    expect(session.choose).not.toHaveBeenCalled();
  });

  it("puts a folder first with Use always, whose room the first one keeps empty", () => {
    const session = sessionOf();
    render(createElement(Harness, { initial: HERE_ONLY, session }));
    const withButton = () =>
      cards().map((entry) => within(entry).queryByRole("button", { name: /use_always/ }) !== null);
    const withRoom = () => cards().map((entry) => alwaysRooms(entry).length);
    expect(withButton()).toEqual([false, true, true]);
    expect(withRoom()).toEqual([1, 0, 0]);

    fireEvent.click(alwaysButton("Second"));
    expect(order()).toEqual(["Second", "First", "Data folder"]);
    fireEvent.click(alwaysButton("Data folder"));
    expect(order()).toEqual(["Data folder", "Second", "First"]);
    expect(withButton()).toEqual([false, true, true]);
    expect(withRoom()).toEqual([1, 0, 0]);
    for (const name of ["Data folder", "First"])
      expect(within(card(name)).getByText("folder_list.badge.unsaved")).toBeDefined();
    // The card under the button is not chosen for this run.
    expect(session.choose).not.toHaveBeenCalled();
    const menu = openMenu("First");
    pressMoreOptions(menu);
    expect(entries(menu)).not.toContain("folder_list.action.use_always");
  });

  it("leaves the focus on the card that Use always moved, whose button is gone", () => {
    render(createElement(Harness, { initial: HERE_ONLY }));
    const button = alwaysButton("Second");
    button.focus();
    expect(document.activeElement).toBe(button);
    fireEvent.click(button);
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "action.row_options Second" }),
    );
  });

  it("shows neither Use always nor its room in a list with one choice", () => {
    render(createElement(Harness, { initial: {} }));
    expect(cards()).toHaveLength(1);
    expect(screen.queryByRole("button", { name: /use_always/ })).toBeNull();
    expect(alwaysRooms(cards()[0])).toHaveLength(0);
  });

  it("holds Use always on a choice that cannot go first", () => {
    render(
      createElement(Harness, {
        initial: HERE_ONLY,
        choiceBlocked: (choice) => (choice === 2 ? "Marked for deletion" : null),
      }),
    );
    const held = alwaysButton("Second", ". Marked for deletion");
    expect(held.disabled).toBe(true);
    // A button that is off takes no mouse, so what holds it says why.
    expect(held.parentElement?.title).toContain("Marked for deletion");
    expect(alwaysButton("Data folder").disabled).toBe(false);
  });

  it("moves the default folder with the grip keyboard controls", () => {
    render(createElement(Harness, { initial: HERE_ONLY }));
    fireEvent.keyDown(
      within(card("Data folder")).getByRole("button", { name: "action.drag_reorder" }),
      { key: "ArrowUp" },
    );
    expect(order()).toEqual(["First", "Data folder", "Second"]);
  });
  it("inserts the first folder at the typed position and preserves the other choices", () => {
    render(createElement(Harness, { initial: HERE_ONLY }));
    choose("First", "folder_list.action.edit");
    fireEvent.change(within(card("First")).getByRole("spinbutton"), { target: { value: "3" } });
    expect(order()).toEqual(["Second", "Data folder", "First"]);
  });

  it("moves a fixed choice to the place typed in its editor, which opens on that field", () => {
    render(createElement(Harness, { initial: HERE_ONLY }));
    choose("Data folder", "folder_list.action.edit");
    const field = () => within(card("Data folder")).getByRole<HTMLInputElement>("spinbutton");
    expect(field()).toBe(document.activeElement);
    expect(field().value).toBe("3");
    fireEvent.change(field(), { target: { value: "1" } });
    expect(order()).toEqual(["Data folder", "First", "Second"]);
    expect(field()).toBe(document.activeElement);
    choose("Data folder", "folder_list.action.edit");
    expect(within(card("Data folder")).queryByLabelText("folder_list.field.name")).toBeNull();
  });

  it("has no place to change while the list holds one choice", () => {
    render(createElement(Harness, { initial: {} }));
    expect(screen.queryByRole("button", { name: "action.drag_reorder" })).toBeNull();
    expect(screen.queryByRole("button", { name: "action.row_options Data folder" })).toBeNull();
  });

  describe("a card that moves", () => {
    let seen: HTMLElement[];
    beforeEach(() => {
      vi.useFakeTimers();
      seen = [];
      Element.prototype.scrollIntoView = function (this: HTMLElement) {
        seen.push(this);
      };
    });
    afterEach(() => {
      vi.useRealTimers();
      Reflect.deleteProperty(Element.prototype, "scrollIntoView");
    });
    const wait = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
    /** The names of the cards that wear the mark of a move. */
    const marked = () => cards().filter((item) => item.style.backgroundColor !== "");

    /** Fourteen folders, Folder 1 to Folder 14, above the default folder. */
    function renderLong() {
      const rows = Array.from({ length: 14 }, (_, index) => ({
        number: index + 1,
        name: `Folder ${index + 1}`,
        path: `/media/${index + 1}`,
      }));
      const order = [...rows.map((row) => row.number), "default" as const];
      const initial = { [HERE.id]: { system: "linux" as const, order, next_number: 15, rows } };
      render(createElement(Harness, { initial }));
    }
    const placeOf = (label: string) => cards().indexOf(card(label)) + 1;
    /** Opens the Position field of `label`, as a person who clicks into it. */
    function openPosition(label: string) {
      choose(label, "folder_list.action.edit");
      wait(1_000);
      const field = within(card(label)).getByRole<HTMLInputElement>("spinbutton");
      field.focus();
      // The editor itself came into sight as it opened.
      seen.length = 0;
      return field;
    }
    const type = (field: HTMLInputElement, value: string) =>
      fireEvent.change(field, { target: { value } });

    it("brings a panel that opens in a card into sight, once it is open", () => {
      render(createElement(Harness, { initial: HERE_ONLY, confirmRemove: () => "Sure?" }));
      const shown = (part: HTMLElement) => seen.some((panel) => panel.contains(part));
      choose("Second", "folder_list.action.edit");
      const name = within(card("Second")).getByLabelText("folder_list.field.name");
      expect(shown(name)).toBe(false);
      wait(1_000);
      expect(shown(name)).toBe(true);
      seen.length = 0;
      chooseMore("First", "folder_list.action.remove");
      wait(1_000);
      expect(shown(within(card("First")).getByText("Sure?"))).toBe(true);
    });

    it("comes into sight at once by its grip or Use always, and stays marked for a moment", () => {
      render(createElement(Harness, { initial: HERE_ONLY }));
      fireEvent.keyDown(
        within(card("First")).getByRole("button", { name: "action.drag_reorder" }),
        { key: "ArrowDown" },
      );
      expect(order()).toEqual(["Second", "First", "Data folder"]);
      expect(seen).toEqual([card("First")]);
      expect(marked()).toEqual([card("First")]);
      fireEvent.click(alwaysButton("First"));
      expect(seen).toEqual([card("First"), card("First")]);
      expect(marked()).toEqual([card("First")]);
      wait(2_000);
      expect(marked()).toEqual([]);
    });

    it.each([
      ["Folder 2", "8"],
      ["Folder 8", "2"],
    ])("comes into sight from %s to the Position %s, whose field keeps the focus", (name, to) => {
      renderLong();
      const field = openPosition(name);
      type(field, to);
      expect(placeOf(name)).toBe(Number(to));
      expect(document.activeElement).toBe(field);
      wait(1_000);
      expect(seen).toEqual([card(name)]);
      expect(marked()).toEqual([card(name)]);
      expect(document.activeElement).toBe(field);
    });

    it("goes by place 1 to place 12 as 12 is typed, and the page follows once", () => {
      renderLong();
      const field = openPosition("Folder 5");
      type(field, "1");
      expect(placeOf("Folder 5")).toBe(1);
      wait(200);
      expect(seen).toEqual([]);
      type(field, "12");
      expect(placeOf("Folder 5")).toBe(12);
      expect(document.activeElement).toBe(field);
      expect(field.value).toBe("12");
      wait(1_000);
      expect(seen).toEqual([card("Folder 5")]);
    });

    it("stays where it is while the Position is empty", () => {
      renderLong();
      const field = openPosition("Folder 5");
      type(field, "");
      wait(1_000);
      expect([field.value, placeOf("Folder 5"), seen]).toEqual(["", 5, []]);
      fireEvent.blur(field);
      expect(field.value).toBe("5");
    });
  });

  it("drops a dragged card on the closest one, also between two cards and after a scroll", () => {
    let scrolled = 0;
    const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect");
    // Cards of 80, with 10 between them.
    rect.mockImplementation(function (this: HTMLElement) {
      const top = cards().indexOf(this) * 90 - scrolled;
      return { top, bottom: top + 80 } as DOMRect;
    });
    const element = HTMLElement.prototype;
    element.setPointerCapture = () => undefined;
    element.hasPointerCapture = () => false;
    /** Presses `label`'s grip, and lets go at `to`, with the page scrolled by `scroll` meanwhile. */
    const drag = (label: string, to: number, scroll = 0) => {
      const grip = within(card(label)).getByRole("button", { name: "action.drag_reorder" });
      const at = (clientY: number) => ({ clientX: 0, clientY, button: 0, bubbles: true });
      fireEvent(grip, new MouseEvent("pointerdown", at(0)));
      fireEvent(grip, new MouseEvent("pointermove", at(40)));
      scrolled = scroll;
      fireEvent(grip, new MouseEvent("pointerup", at(to)));
      scrolled = 0;
    };
    try {
      render(createElement(Harness, { initial: HERE_ONLY }));
      drag("First", 172);
      expect(order()).toEqual(["Second", "First", "Data folder"]);
      drag("Second", 500);
      expect(order()).toEqual(["First", "Data folder", "Second"]);
      drag("First", 40, 90);
      expect(order()).toEqual(["Data folder", "First", "Second"]);
    } finally {
      rect.mockRestore();
      Reflect.deleteProperty(element, "setPointerCapture");
      Reflect.deleteProperty(element, "hasPointerCapture");
    }
  });

  it("scrolls its pane while a card is dragged near an edge, as far as the list goes", () => {
    const frames: (() => void)[] = [];
    vi.stubGlobal("requestAnimationFrame", (run: () => void) => frames.push(run));
    const cancelled = vi.fn();
    vi.stubGlobal("cancelAnimationFrame", cancelled);
    // A frame scrolls by the time since the one before it.
    let clock = 0;
    const now = vi.spyOn(Date, "now").mockImplementation(() => (clock += 16));
    const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect");
    const element = HTMLElement.prototype;
    element.setPointerCapture = () => undefined;
    element.hasPointerCapture = () => false;
    try {
      const { container } = render(createElement(Harness, { initial: HERE_ONLY }));
      // A pane of 200 around cards of 100 each.
      container.style.overflowY = "auto";
      Object.defineProperty(container, "scrollHeight", { value: 1000 });
      Object.defineProperty(container, "clientHeight", { value: 200 });
      rect.mockImplementation(function (this: HTMLElement) {
        if (this === container) return { top: 0, bottom: 200 } as DOMRect;
        const top = cards().indexOf(this) * 100 - container.scrollTop;
        return { top, bottom: top + 100 } as DOMRect;
      });
      const run = (count: number) => {
        for (let i = 0; i < count; i++) act(() => frames.pop()?.());
      };
      const grip = within(card("First")).getByRole("button", { name: "action.drag_reorder" });
      const pointer = (type: string, clientY: number) =>
        fireEvent(grip, new MouseEvent(type, { clientY, button: 0, bubbles: true }));

      pointer("pointerdown", 50);
      pointer("pointermove", 100);
      run(3);
      expect(container.scrollTop).toBe(0);
      pointer("pointermove", 200);
      run(1);
      const first = container.scrollTop;
      expect(first).toBeGreaterThan(0);
      run(200);
      expect(container.scrollTop).toBeGreaterThanOrEqual(100);
      // The list ends at 300: the pane has nothing of it left to show.
      expect(container.scrollTop).toBeLessThan(100 + first);
      pointer("pointerup", 200);
      expect(order()).toEqual(["Second", "Data folder", "First"]);
      expect(cancelled).toHaveBeenCalled();
    } finally {
      now.mockRestore();
      rect.mockRestore();
      vi.unstubAllGlobals();
      Reflect.deleteProperty(element, "setPointerCapture");
      Reflect.deleteProperty(element, "hasPointerCapture");
    }
  });

  it("edits, moves, and removes from a row's menu", () => {
    render(createElement(Harness, { initial: HERE_ONLY }));

    choose("Second", "folder_list.action.edit");
    expect(within(card("Second")).getByLabelText("folder_list.field.name")).toBeDefined();

    fireEvent.click(alwaysButton("Second"));
    expect(order()).toEqual(["Second", "First", "Data folder"]);

    chooseMore("Second", "folder_list.action.remove");
    expect(order()).toEqual(["First", "Data folder"]);
    expect(within(card("Second")).getByText("folder_list.badge.removing")).toBeDefined();

    // Undo gives the row its place back.
    fireEvent.click(
      within(card("Second")).getByRole("button", { name: "folder_list.action.undo_remove" }),
    );
    expect(screen.queryByText("folder_list.badge.removing")).toBeNull();
    expect(order()).toContain("Second");

    // A row that was never saved goes at once.
    fireEvent.click(screen.getByRole("button", { name: "folder_list.action.add" }));
    chooseMore("folder_list.row.unnamed 1", "folder_list.action.remove");
    expect(screen.queryByText("folder_list.row.unnamed 1")).toBeNull();
  });

  it("keeps Copy path, Remove from the list, and what the row cannot do under More options", () => {
    render(createElement(Harness, { initial: HERE_ONLY }));
    const menu = openMenu("First");
    // A folder of this computer opens in its file manager.
    const inSight = ["folder_list.action.edit", "action.open_folder"];
    expect(entries(menu)).toEqual([...inSight, "app.menu.more"]);
    pressMoreOptions(menu);
    expect(entries(menu)).toEqual([
      ...inSight,
      "folder_list.action.copy_path",
      "folder_list.action.remove",
    ]);
  });

  it("keeps each edit in the draft as typed, and Edit again closes the fields", async () => {
    render(createElement(Harness, { initial: HERE_ONLY }));
    choose("Second", "folder_list.action.edit");
    fireEvent.change(within(card("Second")).getByLabelText("folder_list.field.path"), {
      target: { value: "/media/other" },
    });
    expect(within(card("Second")).getByText("/media/other")).toBeDefined();
    // The fields have no button of their own: the window's Save writes them.
    expect(within(card("Second")).queryByRole("button", { name: /done/i })).toBeNull();

    const edit = item(openMenu("Second"), "folder_list.action.edit");
    expect(edit.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(edit);
    await waitFor(() =>
      expect(within(card("Second")).queryByLabelText("folder_list.field.path")).toBeNull(),
    );
    expect(within(card("Second")).getByText("/media/other")).toBeDefined();
  });

  /** What the folder at each path says of its name. */
  const folders =
    (names: Record<string, FolderNameStatus>): NameOf =>
    (path) =>
      names[path] ?? null;
  const NAMED: FolderNameStatus = { text: "Black SSD", locked: null, suggested: null };

  it("shows the name the folder has, which is nothing to save until the person types one", () => {
    render(
      createElement(Harness, {
        initial: HERE_ONLY,
        nameOf: folders({ "/media/second": NAMED }),
      }),
    );
    expect(within(card("Black SSD")).getByText("/media/second")).toBeDefined();
    expect(screen.queryByText("folder_list.badge.unsaved")).toBeNull();

    choose("Black SSD", "folder_list.action.edit");
    const field = () => screen.getByLabelText<HTMLInputElement>("folder_list.field.name");
    expect(field().value).toBe("Black SSD");
    expect(screen.getByText("folder_list.name.shared")).toBeDefined();
    fireEvent.change(field(), { target: { value: "Blue SSD" } });
    expect(within(card("Blue SSD")).getByText("folder_list.badge.unsaved")).toBeDefined();
    fireEvent.change(field(), { target: { value: "Black SSD" } });
    expect(screen.queryByText("folder_list.badge.unsaved")).toBeNull();
  });

  it.each(["away", "too_new"] as const)("locks the name of a folder that is %s", (locked) => {
    render(
      createElement(Harness, {
        initial: HERE_ONLY,
        nameOf: folders({ "/media/first": { text: null, locked, suggested: null } }),
      }),
    );
    choose("First", "folder_list.action.edit");
    const field = screen.getByLabelText<HTMLInputElement>("folder_list.field.name");
    expect(field.readOnly).toBe(true);
    expect(field.value).toBe("First");
    expect(screen.getByText(`folder_list.name.${locked}`)).toBeDefined();
    expect(screen.queryByText("folder_list.name.shared")).toBeNull();
    // Its place and its folder can still change.
    expect(screen.getByLabelText<HTMLInputElement>("folder_list.field.path").readOnly).toBe(false);
  });

  it("starts a folder just added with the name it has, and keeps what the person typed", async () => {
    render(
      createElement(Harness, {
        initial: HERE_ONLY,
        nameOf: folders({
          "/media/new": NAMED,
          "/media/plain": { text: null, locked: null, suggested: "KNUP" },
        }),
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "folder_list.action.add" }));
    const path = () => screen.getByLabelText<HTMLInputElement>("folder_list.field.path");
    const name = () => screen.getByLabelText<HTMLInputElement>("folder_list.field.name");
    fireEvent.change(path(), { target: { value: "/media/new" } });
    await waitFor(() => expect(name().value).toBe("Black SSD"));
    fireEvent.change(path(), { target: { value: "/media/plain" } });
    await waitFor(() => expect(name().value).toBe("KNUP"));
    fireEvent.change(name(), { target: { value: "Mine" } });
    fireEvent.change(path(), { target: { value: "/media/new" } });
    expect(name().value).toBe("Mine");
  });

  it("marks a row whose problem holds the save, whatever its place", () => {
    render(createElement(Harness, { initial: HERE_ONLY }));
    choose("Second", "folder_list.action.edit");
    fireEvent.change(within(card("Second")).getByLabelText("folder_list.field.path"), {
      target: { value: "relative" },
    });
    expect(within(card("Second")).getByText("folder_list.problem.not_absolute")).toBeDefined();
    expect(card("Second").className).toContain("vault-status-recovery");
    expect(card("First").className).not.toContain("vault-status-recovery");
  });

  it("locks the removal and the path of a row an open vault uses, and says why", () => {
    render(
      createElement(Harness, {
        initial: HERE_ONLY,
        rowInUse: (row) => row.number === 2,
      }),
    );
    const second = card("Second");
    const menu = openMenu("Second");
    pressMoreOptions(menu);
    expect(item(menu, "folder_list.action.remove").disabled).toBe(true);
    expect(within(menu).getByText("folder_list.row.in_use")).toBeDefined();

    fireEvent.click(item(menu, "folder_list.action.edit"));
    expect(within(second).getByLabelText("folder_list.field.path")).toHaveProperty(
      "readOnly",
      true,
    );
    expect(within(second).queryByRole("button", { name: "folder_list.action.browse" })).toBeNull();
    expect(within(second).getByText("folder_list.row.in_use")).toBeDefined();
    // Its name can still change, and the other row can still go.
    expect(within(second).getByLabelText("folder_list.field.name")).toHaveProperty(
      "readOnly",
      false,
    );
    const first = openMenu("First");
    pressMoreOptions(first);
    expect(item(first, "folder_list.action.remove").disabled).toBe(false);
  });

  it("marks both swapped choices until their order is restored and keeps field edits marked", () => {
    render(createElement(Harness, { initial: HERE_ONLY }));
    const badge = (label: string) =>
      within(card(label)).queryByText("folder_list.badge.unsaved") !== null;
    expect(badge("First") || badge("Second")).toBe(false);

    choose("Second", "folder_list.action.edit");
    fireEvent.change(within(card("Second")).getByRole("spinbutton"), { target: { value: "1" } });
    expect(badge("First")).toBe(true);
    expect(badge("Second")).toBe(true);
    expect(badge("Data folder")).toBe(false);
    fireEvent.change(within(card("Second")).getByRole("spinbutton"), { target: { value: "2" } });
    expect(badge("First") || badge("Second")).toBe(false);

    choose("First", "folder_list.action.edit");
    fireEvent.change(within(card("First")).getByLabelText("folder_list.field.name"), {
      target: { value: "First drive" },
    });
    expect(badge("First drive")).toBe(true);
    expect(badge("Second")).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "folder_list.action.add" }));
    expect(badge("folder_list.row.unnamed 1")).toBe(true);
  });

  it("marks nothing as not saved where nothing is saved yet", () => {
    render(createElement(Harness, { initial: HERE_ONLY, markUnsaved: false }));
    fireEvent.click(screen.getByRole("button", { name: "folder_list.action.add" }));
    expect(screen.queryByText("folder_list.badge.unsaved")).toBeNull();
  });

  it("names a folder with no name by its place, and one the person named as they did", () => {
    const rows = ["", "", "Folder 4", ""].map((name, index) => ({
      number: index + 5,
      name,
      path: `/media/${index + 5}`,
    }));
    const group = { system: "linux" as const, order: [5, 6, 7, 8, "default" as const], rows };
    render(createElement(Harness, { initial: { [HERE.id]: { ...group, next_number: 9 } } }));
    const named = () =>
      ["/media/5", "/media/6", "/media/7", "/media/8"].map(
        (path) =>
          within(card(path)).getByText(/^(folder_list\.row\.unnamed \d|Folder 4)$/).textContent,
      );
    const unnamed = (place: number) => `folder_list.row.unnamed ${place}`;
    expect(named()).toEqual([unnamed(1), unnamed(2), "Folder 4", unnamed(4)]);

    // Two folders that change places change names.
    fireEvent.click(alwaysButton(unnamed(2)));
    expect(named()).toEqual([unnamed(2), unnamed(1), "Folder 4", unnamed(4)]);

    // One taken off the list keeps the name of its saved place.
    chooseMore(unnamed(1), "folder_list.action.remove");
    expect(named()).toEqual([unnamed(1), unnamed(2), "Folder 4", unnamed(3)]);
  });

  it("adds a folder first and open to take its path, which the row then asks for", () => {
    render(createElement(Harness, { initial: HERE_ONLY }));
    const add = screen.getByRole("button", { name: "folder_list.action.add" });
    fireEvent.click(add);
    expect(order()).toEqual(["folder_list.row.unnamed 1", "First", "Second", "Data folder"]);
    const added = card("folder_list.row.unnamed 1");
    expect(within(added).getByText("folder_list.problem.empty")).toBeDefined();
    expect(within(added).getByLabelText("folder_list.field.path")).toBe(document.activeElement);
    // The button sits above the list, so the new row opens right under it.
    expect(add.compareDocumentPosition(added) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("says what to do about a saved folder that does not answer, with a check of it alone", () => {
    const states: Record<string, FolderState> = {
      "/media/first": "missing",
      "/media/second": "upriv_folder_gone",
    };
    const onCheckAgain = vi.fn();
    const shown = (props: Partial<FolderListProps<AppBackupChoice>> = {}) => {
      cleanup();
      render(
        createElement(Harness, {
          initial: HERE_ONLY,
          rowState: (row) => states[row.path] ?? null,
          onCheckAgain,
          ...props,
        }),
      );
      return ["First", "Second"].map((name) => ({
        hint: within(card(name)).queryByText(/^folder_list\.row\./)?.textContent ?? null,
        check: within(card(name)).queryByRole("button", { name: CHECK_AGAIN }),
      }));
    };

    const [first, second] = shown();
    expect(first?.hint).toBe("folder_list.row.away");
    expect(second?.hint).toBe("folder_list.row.upriv_folder_gone");
    if (second?.check) fireEvent.click(second.check);
    expect(onCheckAgain.mock.calls).toEqual([["/media/second"]]);

    // Rows that cannot leave the list say only that they can be checked.
    for (const props of [{ lockedHint: "newer" }, { rowInUse: () => true }]) {
      for (const row of shown(props)) {
        expect(row.hint).toBeNull();
        expect(row.check).not.toBeNull();
      }
    }
    // The window's own work holds the check, and one marked for deletion offers none.
    expect(shown({ disabled: true })[0]?.check).toHaveProperty("disabled", true);
    expect(shown({ rowEditBlocked: () => "marked" })).toEqual([NO_CHECK, NO_CHECK]);

    states["/media/first"] = "not_responding";
    for (const state of ["ok", "no_permission", "no_room", "refused"] as const) {
      states["/media/second"] = state;
      const [stuck, other] = shown();
      expect(stuck?.hint).toBe("folder_list.row.away");
      expect(other).toEqual(NO_CHECK);
    }
  });

  it("says nothing of a folder added, changed, or taken off in the draft", () => {
    render(createElement(Harness, { initial: HERE_ONLY, rowState: MISSING }));
    fireEvent.click(screen.getByRole("button", { name: "folder_list.action.add" }));
    const added = card("folder_list.row.unnamed 1");
    fireEvent.change(within(added).getByLabelText("folder_list.field.path"), {
      target: { value: "/media/new" },
    });
    chooseMore("Second", "folder_list.action.remove");
    expect(screen.getAllByRole("button", { name: CHECK_AGAIN })).toHaveLength(1);
    expect(within(card("First")).getByText("folder_list.row.away")).toBeDefined();
  });

  it("offers one check on the first card, also of a fixed choice", () => {
    const onCheckAgain = vi.fn();
    const props = { firstCheckAgain: true, onCheckAgain };
    render(createElement(Harness, { initial: HERE_ONLY, rowState: MISSING, ...props }));
    expect(within(card("First")).getAllByRole("button", { name: CHECK_AGAIN })).toHaveLength(1);
    cleanup();
    render(createElement(Harness, { initial: {}, ...props }));
    fireEvent.click(screen.getByRole("button", { name: CHECK_AGAIN }));
    expect(onCheckAgain.mock.calls).toEqual([[undefined]]);
  });

  it("marks the first card alone while it misses a step, with what clears it inside", () => {
    render(
      createElement(Harness, {
        initial: HERE_ONLY,
        firstAttention: true,
        firstFooter: createElement("p", null, "Marked"),
      }),
    );
    expect(card("First").className).toContain("vault-status-recovery");
    expect(card("Second").className).not.toContain("vault-status-recovery");
    expect(within(card("First")).getByText("Marked")).toBeDefined();
    expect(screen.getAllByText("Marked")).toHaveLength(1);
  });

  it("offers a choice the list does not hold, and says why while the window needs a folder", () => {
    function Unlocked() {
      const [groups, setGroups] = useState<DeviceGroups<AppUnlockedChoice>>({});
      const empty = (groups[HERE.id]?.order.length ?? 0) === 0;
      return createElement(FolderList<AppUnlockedChoice>, {
        label: "Backups",
        policy: APP_UNLOCKED_LIST,
        groups,
        saved: {},
        here: HERE,
        fixed: [{ choice: "beside_data_folder", title: "Data folder" }],
        missing: empty ? "Choose a folder" : null,
        pickFolder: async () => null,
        onChange: setGroups,
      });
    }
    render(createElement(Unlocked));
    // Nothing is in the order: the choice waits below it.
    expect(screen.queryByRole("list", { name: "Backups" })).toBeNull();
    expect(screen.getByText("folder_list.choice.not_listed")).toBeDefined();
    expect(screen.getByRole("status").textContent).toBe("Choose a folder");

    fireEvent.click(screen.getByRole("button", { name: "folder_list.action.add_choice" }));
    expect(order()).toEqual(["Data folder"]);
    expect(screen.queryByText("Choose a folder")).toBeNull();
    expect(screen.queryByText("folder_list.choice.not_listed")).toBeNull();

    choose("Data folder", "folder_list.action.stop_using");
    expect(screen.getByText("folder_list.choice.not_listed")).toBeDefined();
  });

  it("shows no device header with only this device", () => {
    render(createElement(Harness, { initial: HERE_ONLY }));
    expect(screen.queryByText("folder_list.this_device")).toBeNull();
    expect(screen.queryByText("folder_list.other_devices")).toBeNull();
  });

  it("names each device by its system and the start of its ID once another device has a group", () => {
    render(createElement(Harness, { initial: WITH_OTHERS }));
    expect(screen.getByText("folder_list.this_device")).toBeDefined();
    expect(screen.getByText("device.name device.system.linux aaaaa")).toBeDefined();
    expect(screen.getByText("folder_list.other_devices")).toBeDefined();
    // Collapsed, a device says what it tries first.
    const desk = screen.getByRole("button", { name: "device.name device.system.windows bbbbb" });
    expect(desk.getAttribute("aria-expanded")).toBe("false");
    expect(desk.textContent).toContain("folder_list.first_there Drive");
  });
});

describe("OtherDevices", () => {
  function expand(label: RegExp) {
    fireEvent.click(
      screen.getByRole("button", { name: new RegExp("^device\\.name.*" + label.source) }),
    );
  }

  it("names each device by its data folder label", () => {
    render(
      createElement(DeviceNamesProvider, {
        names: {
          [DESK]: { system: "windows", number: 2, name: "Work" },
          [HERE.id]: { system: "linux", number: 1, name: "Home" },
        },
        children: createElement(Harness, { initial: WITH_OTHERS }),
      }),
    );
    expect(screen.getByRole("button", { name: /^device.name.*Work.*bbbbb/ })).toBeDefined();
    expect(screen.getByText(/Home.*aaaaa/)).toBeDefined();
    expect(screen.queryByText(/Ubuntu 22\.04/)).toBeNull();
    // A device that wrote no name is named by its system.
    expect(
      screen.getByRole("button", { name: /^device.name.*device\.system\.android.*ccccc/ }),
    ).toBeDefined();
  });

  it("shows its whole order, which its menus change", () => {
    render(createElement(Harness, { initial: WITH_OTHERS }));
    expand(/bbbbb/);
    const others = within(screen.getByRole("region", { name: "folder_list.other_devices" }));
    const theirs = () => others.getAllByRole("listitem").map((entry) => entry.textContent);
    expect(theirs()).toEqual([
      expect.stringContaining("Drive"),
      expect.stringContaining("folder_list.choice.default"),
    ]);
    fireEvent.keyDown(others.getAllByRole("button", { name: "action.drag_reorder" })[1], {
      key: "ArrowUp",
    });
    expect(others.getAllByText("folder_list.badge.unsaved")).toHaveLength(2);
    expect(theirs()).toEqual([
      expect.stringContaining("folder_list.choice.default"),
      expect.stringContaining("Drive"),
    ]);
    expect(screen.getByRole("button", { name: /^device.name.*bbbbb/ }).textContent).toContain(
      "folder_list.first_there folder_list.choice.default",
    );
  });

  it("puts a choice first with Use always in that device's list alone", () => {
    render(createElement(Harness, { initial: WITH_OTHERS }));
    expand(/bbbbb/);
    const others = within(screen.getByRole("region", { name: "folder_list.other_devices" }));
    const theirs = () => others.getAllByRole("listitem");
    const before = order();
    const press = (name: string) =>
      fireEvent.click(
        others.getByRole("button", { name: `folder_list.action.use_always: ${name}` }),
      );
    expect(alwaysRooms(theirs()[0])).toHaveLength(1);

    press("folder_list.choice.default");
    expect(theirs()[0].textContent).toContain("folder_list.choice.default");
    expect(others.getAllByText("folder_list.badge.unsaved")).toHaveLength(2);
    press("Drive");
    expect(theirs()[0].textContent).toContain("Drive");
    expect(others.queryByText("folder_list.badge.unsaved")).toBeNull();
    expect(order()).toEqual(before);
    // What to use this time is a choice of the Upriv that runs here.
    const menu = openMenu("Drive");
    pressMoreOptions(menu);
    expect(entries(menu)).not.toContain("folder_list.action.use_this_time");
  });

  it("offers Copy path for a computer's rows and none for a phone's, and no copy here", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(createElement(Harness, { initial: WITH_OTHERS }));
    expand(/bbbbb/);
    const drive = openMenu("Drive");
    pressMoreOptions(drive);
    expect(entries(drive)).toEqual([
      "folder_list.action.edit",
      "folder_list.action.copy_path",
      "folder_list.action.remove",
    ]);
    fireEvent.click(item(drive, "folder_list.action.copy_path"));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("D:\\Backups"));
    expect(await screen.findByText("toast.path_copied D:\\Backups")).toBeDefined();
    // Nothing copies a device's folders into this one.
    expect(screen.queryByRole("button", { name: /copy_all/ })).toBeNull();

    expand(/ccccc/);
    // A phone's tree shows where it is, not its address.
    expect(screen.getByText("1234-5678/Upriv")).toBeDefined();
    expect(screen.getByText("folder_list.phone_typed_hint")).toBeDefined();
    const phoneRow = openMenu("Card");
    pressMoreOptions(phoneRow);
    expect(within(phoneRow).getByText("folder_list.action.remove")).toBeDefined();
    expect(within(phoneRow).queryByText("folder_list.action.copy_path")).toBeNull();
  });

  it("changes the name of another device's folder only before that device used it", () => {
    const used = structuredClone(WITH_OTHERS);
    used[DESK].rows[0].id = "f".repeat(32);
    render(createElement(Harness, { initial: used }));
    const field = () => screen.getByLabelText<HTMLInputElement>("folder_list.field.name");
    expand(/bbbbb/);
    choose("Drive", "folder_list.action.edit");
    expect(field().readOnly).toBe(true);
    expect(screen.getByText(/^folder_list\.name\.other_device .*bbbbb/)).toBeDefined();
    choose("Drive", "folder_list.action.edit");
    cleanup();

    render(createElement(Harness, { initial: WITH_OTHERS }));
    expand(/bbbbb/);
    choose("Drive", "folder_list.action.edit");
    fireEvent.change(field(), { target: { value: "Desk drive" } });
    expect(screen.getByRole("button", { name: "action.row_options Desk drive" })).toBeDefined();
  });

  it("says when the path could not be copied", async () => {
    const writeText = vi.fn(async () => Promise.reject(new Error("denied")));
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(createElement(Harness, { initial: HERE_ONLY }));
    chooseMore("First", "folder_list.action.copy_path");
    expect(await screen.findByText("toast.path_copy_failed")).toBeDefined();
  });

  it("marks another device whose row holds the save, collapsed or not", () => {
    render(createElement(Harness, { initial: WITH_OTHERS }));
    const device = () =>
      screen.getByRole("button", { name: /^device.name.*bbbbb/ }).parentElement?.parentElement
        ?.className ?? "";
    expect(device()).not.toContain("vault-status-recovery");
    expand(/bbbbb/);
    choose("Drive", "folder_list.action.edit");
    const others = within(screen.getByRole("region", { name: "folder_list.other_devices" }));
    fireEvent.change(others.getByLabelText("folder_list.field.path"), {
      target: { value: "relative" },
    });
    expect(screen.getByText("folder_list.problem.not_absolute")).toBeDefined();
    expect(device()).toContain("vault-status-recovery");
    expand(/bbbbb/);
    expect(device()).toContain("vault-status-recovery");
  });

  it("keeps a device whose last folder is removed", () => {
    render(createElement(Harness, { initial: WITH_OTHERS }));
    expand(/bbbbb/);
    chooseMore("Drive", "folder_list.action.remove");
    const desk = screen.getByRole("button", { name: /^device.name.*bbbbb/ });
    expect(desk.textContent).toContain("folder_list.first_there folder_list.choice.default");
    expect(screen.getByText("folder_list.badge.removing")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "folder_list.action.undo_remove" }));
    expect(screen.getByText("Drive")).toBeDefined();
  });

  it("puts back a choice taken off another device's list", () => {
    const saved: DeviceGroups<AppUnlockedChoice> = {
      [DESK]: {
        system: "windows",
        order: ["beside_data_folder"],
        next_number: 1,
        rows: [],
      },
    };
    function Unlocked() {
      const [groups, setGroups] = useState(saved);
      return createElement(FolderList<AppUnlockedChoice>, {
        label: "Unlocked folders",
        policy: APP_UNLOCKED_LIST,
        groups,
        saved,
        here: HERE,
        fixed: [],
        pickFolder: async () => null,
        onChange: setGroups,
      });
    }
    render(createElement(Unlocked));
    expand(/bbbbb/);
    const beside = "folder_list.choice.beside_data_folder";
    expect(screen.queryByText("folder_list.choice.not_listed")).toBeNull();
    choose(beside, "folder_list.action.stop_using");
    expect(screen.getByText("folder_list.device_no_folders")).toBeDefined();
    expect(screen.getByText("folder_list.choice.not_listed")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "folder_list.action.add_choice" }));
    expect(screen.queryByText("folder_list.choice.not_listed")).toBeNull();
    expect(screen.getByRole("button", { name: `action.row_options ${beside}` })).toBeDefined();
  });

  it("keeps Remove device under More options once the card also renames it", () => {
    render(
      createElement(DeviceNamesProvider, {
        names: { [DESK]: { system: "windows", number: 1, name: "Desk" } },
        activation: "A",
        service: { load: vi.fn(), save: vi.fn(), renameDevice: vi.fn(async () => ({})) },
        children: createElement(Harness, { initial: WITH_OTHERS }),
      }),
    );
    const menu = openMenu("device.name Desk bbbbb");
    expect(entries(menu)).toEqual(["folder_list.rename", "app.menu.more"]);
    pressMoreOptions(menu);
    expect(entries(menu)).toEqual(["folder_list.rename", "folder_list.action.remove_device"]);
  });

  it("marks removal of another device in its place until Save, with Undo and no question", () => {
    render(createElement(Harness, { initial: WITH_OTHERS }));
    const order = () =>
      within(screen.getByRole("region", { name: "folder_list.other_devices" }))
        .getAllByText(/^device\.name/)
        .map((element) => element.textContent);
    const before = order();
    choose("device.name device.system.windows bbbbb", "folder_list.action.remove_device");
    // An app list's removal reaches every vault's own list.
    expect(screen.getByText(/folder_list.remove_device_marked_app/)).toBeDefined();
    expect(screen.getByText("folder_list.badge.removing")).toBeDefined();
    expect(screen.queryByRole("button", { name: /^device.name.*bbbbb/ })).toBeNull();
    expect(order()).toEqual(before);
    fireEvent.click(screen.getByRole("button", { name: "folder_list.action.undo_remove" }));
    expect(screen.getByRole("button", { name: /^device.name.*bbbbb/ })).toBeDefined();
  });
});

describe("DeviceHeading", () => {
  it("discards drafts and late replies when the label changes", async () => {
    const onChange = vi.fn();
    const label = { system: "windows" as const, name: "Desk" };
    let finish!: () => void;
    const reply = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const renameDevice = vi.fn(async () => {
      await reply;
      return { [DESK]: { ...label, number: 2, name: "Late" } };
    });
    const editor = (number: number, activation = "A") =>
      createElement(DeviceNamesProvider, {
        names: { [DESK]: { ...label, number } },
        activation,
        onChange,
        service: { load: vi.fn(), save: vi.fn(), renameDevice },
        children: createElement(DeviceHeading, {
          device: { id: DESK, system: "windows", kind: "backup_folder" },
          name: "Desk",
          withOthers: true,
          editable: true,
        }),
      });
    const { rerender } = render(editor(2));
    fireEvent.click(screen.getByRole("button", { name: "folder_list.rename" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Late" } });
    fireEvent.click(screen.getByRole("button", { name: "modal.vault_settings.save" }));
    expect(renameDevice).toHaveBeenCalledTimes(1);
    rerender(editor(3));
    expect(screen.queryByRole("textbox")).toBeNull();
    finish();
    await renameDevice.mock.results[0]!.value;
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "folder_list.rename" }));
    expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("Desk");
    rerender(editor(3, "B"));
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  function heading(withOthers: boolean, renameDevice = vi.fn(async () => ({}))) {
    return render(
      createElement(DeviceNamesProvider, {
        names: { [HERE.id]: { system: "linux", number: 1, name: "" } },
        activation: "A",
        service: { load: vi.fn(), save: vi.fn(), renameDevice },
        children: createElement(DeviceHeading, {
          device: { id: HERE.id, system: "linux", kind: "backup_folder", local: true },
          name: "Linux · aaaaa",
          withOthers,
          editable: true,
        }),
      }),
    );
  }

  it("renames in place: Enter saves, Escape cancels, and the tag stays beside the input", () => {
    const renameDevice = vi.fn(async () => ({}));
    heading(true, renameDevice);
    expect(screen.getByText("folder_list.this_device")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "folder_list.rename" }));
    const input = screen.getByRole("textbox");
    expect(screen.getByText("· aaaaa")).toBeDefined();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(renameDevice).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "folder_list.rename" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Laptop" } });
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
    expect(renameDevice).toHaveBeenCalledTimes(1);
  });

  it("is one compact line with the pencil while this device is alone in the list", () => {
    heading(false);
    expect(screen.queryByText("folder_list.this_device")).toBeNull();
    expect(screen.getByText("folder_list.this_device_line Linux · aaaaa")).toBeDefined();
    expect(screen.getByRole("button", { name: "folder_list.rename" })).toBeDefined();
  });
});

describe("RowEditor privacy", () => {
  it("never opens another device's media marker", () => {
    render(
      createElement(RowEditor, {
        position: { place: 1, count: 1, move: vi.fn() },
        name: "",
        nameHeld: null,
        path: "/media/~/Drive",
        onPath: vi.fn(),
        onName: vi.fn(),
      }),
    );
    expect(screen.queryByRole("button", { name: "action.open_folder" })).toBeNull();
  });

  it.each([
    ["how a path is saved", "/home/me/Up", "~/Up", "/home/me/Up", "folder_list.stored"],
    ["where a saved path leads here", "~/Up", "~/Up", "/home/me/Up", "folder_list.resolved"],
    ["that no path can be saved", "/x", null, null, "folder_list.preview_unavailable"],
    ["nothing when the field says it all", "/mnt/Up", "/mnt/Up", "/mnt/Up", null],
  ])("says under the folder %s", async (_, path, stored, resolved, note) => {
    const previewPath = vi.fn(async () => ({ stored, resolved }));
    render(
      createElement(DeviceNamesProvider, {
        names: {},
        service: { load: vi.fn(), save: vi.fn(), previewPath },
        children: createElement(RowEditor, {
          position: { place: 1, count: 1, move: vi.fn() },
          name: "",
          nameHeld: null,
          path,
          system: "linux",
          pickFolder: vi.fn(),
          onPath: vi.fn(),
          onName: vi.fn(),
        }),
      }),
    );
    await act(async () => {
      await previewPath.mock.results[0]?.value;
    });
    const shown = screen.queryAllByText(/^folder_list\.(stored|resolved|preview_unavailable)/);
    expect(shown.map((line) => line.textContent?.split(" ")[0])).toEqual(note ? [note] : []);
  });

  it("uses the resolved picker start and refuses a literal media marker", async () => {
    const pickFolder = vi.fn(async () => "/run/media/~/Drive");
    const onPath = vi.fn();
    const path = "/media/~/Drive";
    const resolved = "/media/local/Drive";
    render(
      createElement(DeviceNamesProvider, {
        names: {},
        service: {
          load: vi.fn(),
          save: vi.fn(),
          previewPath: async () => ({ stored: path, resolved }),
        },
        children: createElement(RowEditor, {
          position: { place: 1, count: 1, move: vi.fn() },
          name: "",
          nameHeld: null,
          path,
          system: "linux",
          pickStart: path,
          pickFolder,
          onPath,
          onName: vi.fn(),
        }),
      }),
    );
    await screen.findByText(/folder_list.resolved/);
    fireEvent.click(screen.getByText("folder_list.action.browse"));
    await screen.findByText("folder_list.literal_marker");
    expect(pickFolder).toHaveBeenCalledWith(resolved);
    expect(onPath).not.toHaveBeenCalled();
  });
});
