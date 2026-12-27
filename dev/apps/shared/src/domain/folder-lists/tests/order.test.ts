import { describe, expect, it } from "vitest";
import cases from "../list-order-cases.json";
import { firstHere, orderHere, settledOrder, usedChoice } from "../order";
import {
  APP_BACKUP_LIST,
  APP_UNLOCKED_LIST,
  DATA_FOLDER_LIST,
  VAULT_BACKUP_LIST,
  VAULT_UNLOCKED_LIST,
  type Choice,
  type FolderListPolicy,
} from "../types";

const LISTS: Record<string, FolderListPolicy<string>> = {
  data_folder: DATA_FOLDER_LIST,
  app_unlocked: APP_UNLOCKED_LIST,
  vault_unlocked: VAULT_UNLOCKED_LIST,
  app_backup: APP_BACKUP_LIST,
  vault_backup: VAULT_BACKUP_LIST,
};

describe("the order of a list", () => {
  it.each(cases)("$what, as core settles it", ({ list, rows, order, settled }) => {
    const numbered = rows.map((number) => ({ number }));
    expect(settledOrder(order, numbered, LISTS[list])).toEqual(settled);
    expect(settledOrder(settled, numbered, LISTS[list])).toEqual(settled);
  });

  it("is the list's own on a device with no group", () => {
    expect(orderHere({}, "a".repeat(32), VAULT_BACKUP_LIST)).toEqual(["inherit", "default_path"]);
    expect(orderHere({}, null, DATA_FOLDER_LIST)).toEqual(["default"]);
    expect(firstHere({}, null, DATA_FOLDER_LIST)).toBe("default");
    expect(firstHere({}, null, APP_UNLOCKED_LIST)).toBeNull();
  });
});

describe("the choice a list leads to", () => {
  const order: Choice<"default_path">[] = [2, 1, "default_path"];
  const used = (answers: Record<string, boolean | null>) =>
    usedChoice(order, (choice) => answers[choice]);

  it("is the first that works, so one that comes back is used again", () => {
    expect(used({ 2: true, 1: true, default_path: true })).toEqual({ state: "found", choice: 2 });
    expect(used({ 2: false, 1: false, default_path: true })).toEqual({
      state: "found",
      choice: "default_path",
    });
    expect(used({ 2: false, 1: false, default_path: false })).toEqual({ state: "none" });
  });

  it("waits for a check above it, and not for one below", () => {
    expect(used({ 2: null, 1: true, default_path: true })).toEqual({ state: "checking" });
    expect(used({ 2: true, 1: null, default_path: true })).toEqual({ state: "found", choice: 2 });
  });
});
