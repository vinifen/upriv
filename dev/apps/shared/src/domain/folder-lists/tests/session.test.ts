import { describe, expect, it } from "vitest";
import { addRow, moveChoice, putFirst, removeRow, setRowPath, type HereDevice } from "../edits";
import { heldChoice, listHere, sessionChange, sessionChoice, sessionOrder } from "../session";
import { APP_BACKUP_LIST, type AppBackupChoice, type DeviceGroups } from "../types";

const here: HereDevice = { id: "a".repeat(32), system: "linux" };
const LIST = APP_BACKUP_LIST;

/** Two rows above the default folder. */
const SAVED: DeviceGroups<AppBackupChoice> = {
  [here.id]: {
    system: "linux",
    order: [1, 2, "default"],
    next_number: 3,
    rows: [
      { number: 1, name: "First", path: "/media/first" },
      { number: 2, name: "Second", path: "/media/second" },
    ],
  },
};

const at = (groups: DeviceGroups<AppBackupChoice>) => listHere(groups, here.id, LIST);
const saved = at(SAVED);

describe("the choice core holds for this run", () => {
  it("is the one of the saved list with the same path", () => {
    expect(heldChoice({ choice: 2, path: "/media/second" }, saved)).toBe(2);
    expect(heldChoice({ choice: "default", path: null }, saved)).toBe("default");
    expect(heldChoice(null, saved)).toBeNull();
    expect(heldChoice({ choice: 2, path: "/media/other" }, saved)).toBeNull();
    expect(heldChoice({ choice: 3, path: "/media/third" }, saved)).toBeNull();
  });

  it("goes before every other choice", () => {
    expect(sessionOrder(saved.order, 2)).toEqual([2, 1, "default"]);
    expect(sessionOrder(saved.order, null)).toEqual(saved.order);
  });
});

describe("the choice of this run after a draft", () => {
  it("stays while folders are added, removed, and moved around it", () => {
    const added = addRow(SAVED, here, LIST, "/media/new").groups;
    const removed = removeRow(added, here.id, 1, LIST);
    const moved = moveChoice(removed, here, 2, 1, LIST);
    for (const draft of [SAVED, added, removed, moved]) {
      expect(sessionChoice({ choice: 2 }, null, saved, at(draft))).toBe(2);
      expect(sessionChoice(undefined, 2, saved, at(draft))).toBe(2);
    }
  });

  it("goes with its card, and needs none once the card is first", () => {
    const removed = removeRow(SAVED, here.id, 2, LIST);
    expect(sessionChoice({ choice: 2 }, null, saved, at(removed))).toBeNull();
    const first = putFirst(SAVED, here, 2, LIST);
    expect(sessionChoice({ choice: 2 }, null, saved, at(first))).toBeNull();
  });

  it("gives the list back to its order when it is given up", () => {
    expect(sessionChoice({ choice: null }, 2, saved, saved)).toBeNull();
  });

  it("keeps the folder in use when only the order changes", () => {
    const kept = { choice: 1, kept: true } as const;
    const moved = moveChoice(SAVED, here, 2, -1, LIST);
    expect(sessionChoice(kept, null, saved, at(moved))).toBe(1);
    // Back in its place, nothing changed.
    expect(sessionChoice(kept, null, saved, saved)).toBeNull();
    // A folder just added and put first is the one to use.
    const added = addRow(moved, here, LIST, "/media/new").groups;
    expect(sessionChoice(kept, null, saved, at(added))).toBeNull();
  });
});

describe("what a save sends of it", () => {
  it("is nothing while core holds the same choice", () => {
    expect(sessionChange(null, null, saved, saved)).toBeUndefined();
    expect(sessionChange(2, 2, saved, saved)).toBeUndefined();
  });

  it("is the choice with its path, or null once it is given up", () => {
    expect(sessionChange(2, null, saved, saved)).toEqual({ choice: 2, path: "/media/second" });
    expect(sessionChange("default", 2, saved, saved)).toEqual({ choice: "default", path: null });
    expect(sessionChange(null, 2, saved, saved)).toBeNull();
  });

  it("is the choice again once its path changed", () => {
    const draft = at(setRowPath(SAVED, here.id, 2, "/media/renamed", LIST));
    expect(sessionChange(2, 2, saved, draft)).toEqual({ choice: 2, path: "/media/renamed" });
  });
});
