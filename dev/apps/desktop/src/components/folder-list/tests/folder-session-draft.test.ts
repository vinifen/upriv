/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { createElement, useState } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  APP_BACKUP_LIST,
  NO_FOLDER_NAME,
  type AppBackupChoice,
  type DeviceGroups,
  type FolderListService,
  type HereDevice,
  type SessionPick,
} from "@upriv/shared";
import { FolderSessionDraft, useFolderListUse, useFolderSessionDraft } from "@upriv/shared/react";
import { pressMoreOptions } from "@/lib/tests/pressMoreOptions";
import { FolderList } from "../FolderList";

vi.mock("@/i18n", () => ({
  useTranslation: () => ({ t: (key: string) => key, locale: "en" }),
}));

const HERE: HereDevice = { id: "a".repeat(32), system: "linux" };
const DESK = "b".repeat(32);
type Groups = DeviceGroups<AppBackupChoice>;

const LISTED: Groups = {
  [HERE.id]: {
    system: "linux",
    order: [1, 2, 3, "default"],
    next_number: 4,
    rows: [
      { number: 1, name: "First", path: "/media/first" },
      { number: 2, name: "Second", path: "/media/second" },
      { number: 3, name: "Third", path: "/media/third" },
    ],
  },
  [DESK]: {
    system: "windows",
    order: [1, "default"],
    next_number: 2,
    rows: [{ number: 1, name: "Drive", path: "D:\\Backups" }],
  },
};

/** What core holds for the app's backup list, and what the window sent it. */
let pick: SessionPick | null;
let sent: (SessionPick | null)[];

const service = {
  session: async (list, _vault, set) => {
    if (list !== "backup_folder") return null;
    if (set !== undefined) {
      sent.push(set);
      pick = set;
    }
    return pick;
  },
  status: async () => ({ state: "ok", details: null, foundAt: null, name: NO_FOLDER_NAME }),
} as Pick<FolderListService, "session" | "status"> as FolderListService;

function Section({ groups, saved, onChange }: Record<"groups" | "saved", Groups> & SectionEdits) {
  const list = useFolderListUse({
    service,
    list: "backup_folder",
    here: HERE,
    vaultId: null,
    groups,
    saved,
    policy: APP_BACKUP_LIST,
  });
  return createElement(FolderList<AppBackupChoice>, {
    label: "Backups",
    policy: APP_BACKUP_LIST,
    groups,
    saved,
    here: HERE,
    fixed: [{ choice: "default", title: "Default folder" }],
    pickFolder: async () => null,
    session: list.session,
    used: list.used,
    leads: list.leads,
    onChange,
  });
}

interface SectionEdits {
  onChange: (groups: Groups) => void;
}

/** A settings window: Save writes the list, then the choice, and it opens again. */
function Window() {
  const [open, setOpen] = useState(true);
  const [saved, setSaved] = useState(LISTED);
  const [draft, setDraft] = useState(LISTED);
  const session = useFolderSessionDraft({
    service,
    open,
    vault: null,
    hereId: HERE.id,
    saved: { unlocked_folder: {}, backup_folder: saved },
    draft: { unlocked_folder: {}, backup_folder: draft },
    onEdit: () => undefined,
  });
  const save = async () => {
    setSaved(draft);
    await session.commit(null);
    setOpen(false);
  };
  return createElement(
    FolderSessionDraft.Provider,
    { value: session.drafts },
    createElement(Section, { groups: draft, saved, onChange: setDraft }),
    createElement("button", { onClick: () => void save() }, session.dirty ? "Save choice" : "Save"),
    createElement("button", { onClick: () => setOpen(true) }, "Open"),
  );
}

async function settle() {
  await act(async () => vi.runAllTimersAsync());
}

async function save() {
  fireEvent.click(screen.getByText(/^Save/));
  await settle();
  fireEvent.click(screen.getByText("Open"));
  await settle();
}

function card(name: string): HTMLElement {
  return within(screen.getByRole("list", { name: "Backups" }))
    .getAllByRole("listitem")
    .find((item) => within(item).queryByText(name))!;
}

function menu(name: string): HTMLElement {
  const trigger = within(card(name)).getByRole("button", { name: "action.row_options" });
  fireEvent.click(trigger);
  return document.getElementById(trigger.getAttribute("aria-controls")!)!;
}

function choose(name: string, action: string, more = false) {
  const opened = menu(name);
  if (more) pressMoreOptions(opened);
  fireEvent.click(within(opened).getByText(action));
}

function putFirst(name: string) {
  const label = `folder_list.action.use_always: ${name}`;
  fireEvent.click(within(card(name)).getByRole("button", { name: label }));
}

/** The card the window says Upriv uses this time. */
function chosen(): string | null {
  const line = screen.queryByText("folder_list.session_only");
  const names = ["First", "Second", "Third", "Default folder", "New"];
  return line && (names.find((name) => card(name)?.contains(line)) ?? "?");
}

beforeAll(() => {
  window.matchMedia = ((media: string) => ({
    matches: false,
    media,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});

beforeEach(async () => {
  vi.useFakeTimers();
  pick = null;
  sent = [];
  render(createElement(Window));
  await settle();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("the choice of this run in a settings window", () => {
  it("can be a folder just added, saved with it", async () => {
    fireEvent.click(screen.getByRole("button", { name: "folder_list.action.add" }));
    fireEvent.change(screen.getByLabelText("folder_list.field.path"), {
      target: { value: "/media/new" },
    });
    fireEvent.change(screen.getByLabelText("folder_list.field.name"), {
      target: { value: "New" },
    });
    await settle();
    putFirst("First");
    fireEvent.click(screen.getByText("New"));
    await settle();
    expect(chosen()).toBe("New");
    await save();
    expect(sent).toEqual([{ choice: 4, path: "/media/new" }]);
    expect(chosen()).toBe("New");
  });

  it("stays through other edits and through saves, another device's among them", async () => {
    fireEvent.click(screen.getByText("Second"));
    choose("First", "folder_list.action.remove", true);
    choose("Third", "folder_list.action.edit");
    fireEvent.change(within(card("Third")).getByLabelText("folder_list.field.name"), {
      target: { value: "Third one" },
    });
    fireEvent.keyDown(
      within(card("Default folder")).getByRole("button", { name: "action.drag_reorder" }),
      { key: "ArrowUp" },
    );
    await settle();
    // First is gone, so the chosen card leads the order and needs no choice.
    expect(chosen()).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "folder_list.action.undo_remove" }));
    await settle();
    expect(chosen()).toBe("Second");
    await save();
    expect(sent).toEqual([{ choice: 2, path: "/media/second" }]);

    // A save that changes only another device's folders sends no choice.
    expect(chosen()).toBe("Second");
    expect(screen.getByText("Save")).toBeDefined();
    await save();
    expect(sent).toHaveLength(1);
    expect(chosen()).toBe("Second");
  });

  it("goes along with a new path of its card", async () => {
    fireEvent.click(screen.getByText("Second"));
    await save();
    choose("Second", "folder_list.action.edit");
    fireEvent.change(within(card("Second")).getByLabelText("folder_list.field.path"), {
      target: { value: "/media/other" },
    });
    await settle();
    await save();
    expect(sent).toEqual([
      { choice: 2, path: "/media/second" },
      { choice: 2, path: "/media/other" },
    ]);
  });

  it.each([
    ["its card is removed", () => choose("Second", "folder_list.action.remove", true)],
    ["Use always puts a card first", () => putFirst("Third")],
    ["it is given up", () => choose("Second", "folder_list.action.not_this_time")],
    ["the first card is chosen", () => fireEvent.click(screen.getByText("First"))],
  ])("ends when %s", async (_why, edit) => {
    fireEvent.click(screen.getByText("Second"));
    await save();
    edit();
    await settle();
    expect(chosen()).toBeNull();
    await save();
    expect(sent).toEqual([{ choice: 2, path: "/media/second" }, null]);
  });

  it("moves to another card that is chosen", async () => {
    fireEvent.click(screen.getByText("Second"));
    await save();
    fireEvent.click(screen.getByText("Third"));
    await settle();
    expect(chosen()).toBe("Third");
    // Given up before Save, the one core holds is back.
    choose("Third", "folder_list.action.not_this_time");
    await settle();
    expect(chosen()).toBe("Second");
    expect(screen.getByText("Save")).toBeDefined();
  });

  it("keeps the folder in use when only cards move", async () => {
    fireEvent.keyDown(within(card("Second")).getByRole("button", { name: "action.drag_reorder" }), {
      key: "ArrowUp",
    });
    await settle();
    expect(chosen()).toBe("First");
    await save();
    expect(sent).toEqual([{ choice: 1, path: "/media/first" }]);
  });
});
