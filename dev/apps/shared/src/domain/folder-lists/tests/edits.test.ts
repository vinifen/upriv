import { describe, expect, it } from "vitest";
import {
  addOptional,
  addRow,
  appendRow,
  displayChoices,
  hasOtherDevices,
  moveChoice,
  normalizeRowName,
  otherGroups,
  putFirst,
  removeGroup,
  removeOptional,
  removeRow,
  removedGroups,
  restoreGroup,
  restoreRow,
  startOver,
  updateRow,
  type HereDevice,
} from "../edits";
import {
  isEmptyListChanges,
  listChanges,
  listDraftBlocks,
  rowProblems,
  rowUnsaved,
} from "../changes";
import { NO_LISTS_SAVED, listsSavedNotice, parseListsSaved } from "../saves";
import { parseDeviceGroups } from "../normalize";
import {
  APP_BACKUP_LIST,
  APP_UNLOCKED_LIST,
  DATA_FOLDER_LIST,
  ROW_NAME_MAX_CHARS,
  VAULT_BACKUP_LIST,
  type DeviceGroups,
} from "../types";

const here: HereDevice = { id: "a".repeat(32), system: "linux" };
const laptop = "b".repeat(32);
const phone = "c".repeat(32);

function withRows(paths: string[]) {
  let groups: DeviceGroups<"default_path"> = {};
  for (const path of paths) groups = addRow(groups, here, APP_BACKUP_LIST, path).groups;
  return groups;
}

describe("folder list edits", () => {
  it("sorts by numeric reservations before unnumbered devices, independently of names", () => {
    const group = withRows(["/home/a"])[here.id];
    const groups = { [phone]: group, [here.id]: group, [laptop]: group };
    const ordered = otherGroups(groups, {}, null, {
      [laptop]: { system: "linux", number: 2, name: "Z" },
      [here.id]: { system: "linux", number: 10, name: "A" },
    });
    expect(ordered.map(({ id }) => id)).toEqual([laptop, here.id, phone]);
  });

  it("numbers rows once and puts a row added here first", () => {
    const groups = withRows(["/mnt/a", "/mnt/b"]);
    const group = groups[here.id];
    expect(group.order).toEqual([2, 1, "default_path"]);
    expect(group.rows.map((row) => row.number)).toEqual([2, 1]);
    const removed = removeRow(groups, here.id, 2, APP_BACKUP_LIST);
    const again = addRow(removed, here, APP_BACKUP_LIST, "/mnt/c");
    expect(again.number).toBe(3);
  });

  it("adds a row to another device below its others, so what it uses first stays", () => {
    const before = { [laptop]: withRows(["/mnt/a"])[here.id] };
    const added = appendRow(before, laptop, APP_BACKUP_LIST, "/mnt/b");
    expect(added.number).toBe(2);
    expect(added.groups[laptop].order).toEqual([1, 2, "default_path"]);
    expect(appendRow({}, laptop, APP_BACKUP_LIST, "/mnt/b").groups).toEqual({});
  });

  it("leaves the next choice first once a row goes", () => {
    let groups = withRows(["/mnt/a", "/mnt/b"]);
    groups = removeRow(groups, here.id, 2, APP_BACKUP_LIST);
    expect(groups[here.id].order).toEqual([1, "default_path"]);
    groups = removeRow(groups, here.id, 1, APP_BACKUP_LIST);
    expect(groups[here.id]).toMatchObject({ rows: [], order: ["default_path"], next_number: 3 });
  });

  it("keeps a device's group once its rows are removed", () => {
    const before = { [laptop]: withRows(["/mnt/b"])[here.id] };
    const emptied = removeRow(before, laptop, 1, APP_BACKUP_LIST);
    expect(emptied[laptop]).toMatchObject({ rows: [], order: ["default_path"] });
    expect(removeGroup(emptied, laptop)[laptop]).toBeUndefined();
  });

  it("makes a group only to hold something", () => {
    expect(putFirst({}, here, "default_path", APP_BACKUP_LIST)).toEqual({});
    let unlocked = addRow({}, here, APP_UNLOCKED_LIST, "/mnt/a").groups;
    unlocked = removeRow(unlocked, here.id, 1, APP_UNLOCKED_LIST);
    // Made and emptied again in the draft: nothing to save.
    expect(isEmptyListChanges(listChanges({}, unlocked, APP_UNLOCKED_LIST))).toBe(true);
  });

  it("moves any choice one place, a fixed one too, and never past the ends", () => {
    const groups = withRows(["/mnt/a", "/mnt/b"]);
    const down = moveChoice(groups, here, 2, 1, APP_BACKUP_LIST);
    expect(down[here.id].order).toEqual([1, 2, "default_path"]);
    expect(down[here.id].rows.map((row) => row.number)).toEqual([1, 2]);
    const up = moveChoice(down, here, "default_path", -1, APP_BACKUP_LIST);
    expect(up[here.id].order).toEqual([1, "default_path", 2]);
    expect(moveChoice(groups, here, 2, -1, APP_BACKUP_LIST)).toBe(groups);
    expect(moveChoice(groups, here, "default_path", 1, APP_BACKUP_LIST)).toBe(groups);
  });

  it("uses a choice always by putting it first, and keeps the others in order", () => {
    const groups = withRows(["/mnt/a", "/mnt/b"]);
    const first = putFirst(groups, here, "default_path", APP_BACKUP_LIST);
    expect(first[here.id].order).toEqual(["default_path", 2, 1]);
    // A list with no group gets one the first time its order differs.
    const made = putFirst({}, here, "default_path", VAULT_BACKUP_LIST);
    expect(made[here.id].order).toEqual(["default_path", "inherit"]);
    expect(putFirst(made, here, "inherit", VAULT_BACKUP_LIST)[here.id].order).toEqual([
      "inherit",
      "default_path",
    ]);
  });

  it("uses the optional choice only while it is in the list", () => {
    let groups = addRow({}, here, APP_UNLOCKED_LIST, "/mnt/a").groups;
    expect(groups[here.id].order).toEqual([1]);
    groups = addOptional(groups, here, APP_UNLOCKED_LIST);
    expect(groups[here.id].order).toEqual([1, "beside_data_folder"]);
    expect(addOptional(groups, here, APP_UNLOCKED_LIST)).toBe(groups);
    groups = putFirst(groups, here, "beside_data_folder", APP_UNLOCKED_LIST);
    expect(groups[here.id].order).toEqual(["beside_data_folder", 1]);
    expect(removeOptional(groups, here, APP_UNLOCKED_LIST)[here.id].order).toEqual([1]);
    expect(putFirst({}, here, "beside_data_folder", APP_UNLOCKED_LIST)[here.id].order).toEqual([
      "beside_data_folder",
    ]);
  });

  it("starts over in a row until its path changes or it goes", () => {
    const groups = withRows(["/mnt/a", "/mnt/b"]);
    const marked = startOver(groups, here.id, 1, true, APP_BACKUP_LIST);
    expect(marked[here.id].start_over).toEqual([1]);
    expect(startOver(marked, here.id, 1, false, APP_BACKUP_LIST)[here.id]).toEqual(groups[here.id]);
    const renamed = updateRow(marked, here.id, 1, { name: "USB" }, APP_BACKUP_LIST);
    expect(renamed[here.id].start_over).toEqual([1]);
    const moved = updateRow(marked, here.id, 1, { path: "/mnt/c" }, APP_BACKUP_LIST);
    expect(moved[here.id].start_over).toBeUndefined();
    expect(removeRow(marked, here.id, 1, APP_BACKUP_LIST)[here.id].start_over).toBeUndefined();
  });

  it("shows devices only while another device has a group", () => {
    const groups = withRows(["/mnt/a"]);
    expect(hasOtherDevices(groups, here.id)).toBe(false);
    const both = { ...groups, [laptop]: { ...groups[here.id], system: "windows" as const } };
    expect(hasOtherDevices(both, here.id)).toBe(true);
    expect(hasOtherDevices(removeGroup(both, laptop), here.id)).toBe(false);
  });

  it("orders the other devices by system, then ID", () => {
    const one = withRows(["/mnt/a"])[here.id];
    const groups = {
      [phone]: { ...one, system: "windows" as const },
      [laptop]: { ...one, system: "windows" as const },
      ["d".repeat(32)]: { ...one, system: "android" as const },
      [here.id]: one,
    };
    expect(otherGroups(groups, {}, here.id).map(({ id }) => id)).toEqual([
      "d".repeat(32),
      laptop,
      phone,
    ]);
  });

  it("caps a row name", () => {
    expect(normalizeRowName(` ${"x".repeat(ROW_NAME_MAX_CHARS + 5)} `)).toHaveLength(
      ROW_NAME_MAX_CHARS,
    );
  });

  it("keeps a name as typed, so a space between words stays, and caps it", () => {
    const groups = withRows(["/mnt/a"]);
    const typed = updateRow(groups, here.id, 1, { name: "My " }, APP_BACKUP_LIST);
    expect(typed[here.id].rows[0].name).toBe("My ");
    const long = updateRow(groups, here.id, 1, { name: "x".repeat(90) }, APP_BACKUP_LIST);
    expect(long[here.id].rows[0].name).toHaveLength(ROW_NAME_MAX_CHARS);
  });
});

describe("removing another device", () => {
  const saved: DeviceGroups<"default"> = parseDeviceGroups(
    {
      [here.id]: { system: "linux", next_number: 2, rows: [{ number: 1, name: "", path: "/a" }] },
      [laptop]: {
        system: "windows",
        next_number: 2,
        rows: [{ number: 1, name: "", path: "D:\\U" }],
      },
      [phone]: { system: "android", next_number: 1, rows: [] },
    },
    DATA_FOLDER_LIST,
  );

  it("marks a saved device until Save, in its place, and Undo brings it back as saved", () => {
    const draft = removeGroup(saved, laptop);
    expect(removedGroups(saved, draft, here.id)).toEqual([laptop]);
    const cards = otherGroups(draft, saved, here.id);
    expect(cards.map(({ id, removed }) => [id, removed])).toEqual([
      [phone, false],
      [laptop, true],
    ]);
    expect(cards[1].group).toBe(saved[laptop]);
    const undone = restoreGroup(draft, saved, laptop);
    expect(undone[laptop]).toBe(saved[laptop]);
    expect(removedGroups(saved, undone, here.id)).toEqual([]);
  });

  it("lets a device made in this draft just go, and never marks this device", () => {
    const added = { ...saved, ["d".repeat(32)]: saved[phone] };
    const draft = removeGroup(added, "d".repeat(32));
    expect(removedGroups(saved, draft, here.id)).toEqual([]);
    expect(otherGroups(draft, saved, here.id).some(({ removed }) => removed)).toBe(false);
    const withoutHere = removeGroup(saved, here.id);
    expect(removedGroups(saved, withoutHere, here.id)).toEqual([]);
  });

  it("leaves a group already in the draft as it is on Undo", () => {
    const edited = moveChoice(saved, { id: laptop, system: "windows" }, 1, 1, DATA_FOLDER_LIST);
    expect(restoreGroup(edited, saved, laptop)).toBe(edited);
  });
});

describe("change sets", () => {
  it("sends only the parts that changed", () => {
    const before = withRows(["/mnt/a"]);
    expect(isEmptyListChanges(listChanges(before, before, APP_BACKUP_LIST))).toBe(true);
    const reordered = putFirst(before, here, "default_path", APP_BACKUP_LIST);
    expect(listChanges(before, reordered, APP_BACKUP_LIST).groups[here.id]).toEqual({
      order: ["default_path", 1],
    });
    const renamed = updateRow(before, here.id, 1, { name: "USB" }, APP_BACKUP_LIST);
    expect(listChanges(before, renamed, APP_BACKUP_LIST).groups[here.id]).toEqual({
      rows: [{ number: 1, name: "USB", path: "/mnt/a" }],
    });
    const marked = startOver(before, here.id, 1, true, APP_BACKUP_LIST);
    expect(listChanges(before, marked, APP_BACKUP_LIST).groups[here.id]).toEqual({
      start_over: [1],
    });
  });

  it("removes a device's group only by Remove device", () => {
    const before = { ...withRows(["/mnt/a"]), [laptop]: withRows(["/mnt/b"])[here.id] };
    expect(listChanges(before, removeGroup(before, laptop), APP_BACKUP_LIST).groups).toEqual({
      [laptop]: { remove: true },
    });
    const emptied = removeRow(before, laptop, 1, APP_BACKUP_LIST);
    expect(listChanges(before, emptied, APP_BACKUP_LIST).groups).toEqual({
      [laptop]: { rows: [], order: ["default_path"] },
    });
  });

  it("checks the path rules only on rows a draft added or changed", () => {
    const before = parseDeviceGroups(
      {
        [here.id]: {
          system: "linux",
          next_number: 2,
          rows: [{ number: 1, name: "", path: "relative" }],
        },
      },
      APP_BACKUP_LIST,
    );
    const after = addRow(before, here, APP_BACKUP_LIST, "/mnt/upriv-unlocked/x").groups;
    const problems = rowProblems(before[here.id], after[here.id], APP_BACKUP_LIST);
    expect([...problems]).toEqual([[2, "overlap"]]);
    const repeated = addRow(after, here, APP_BACKUP_LIST, "/data").groups;
    expect(rowProblems(after[here.id], repeated[here.id], APP_BACKUP_LIST, ["/data/"]).get(3)).toBe(
      "duplicate",
    );
  });

  it("checks every row for a repeat once the rows change, as core does", () => {
    // A row saved before the data folder came to the same place.
    const before = withRows(["/data", "/mnt/b"]);
    const renamed = updateRow(before, here.id, 2, { name: "Drive" }, APP_BACKUP_LIST);
    expect([...rowProblems(before[here.id], renamed[here.id], APP_BACKUP_LIST, ["/data"])]).toEqual(
      [[1, "duplicate"]],
    );
    // Another order alone sends no rows: nothing to refuse.
    const moved = putFirst(before, here, 1, APP_BACKUP_LIST);
    expect(rowProblems(before[here.id], moved[here.id], APP_BACKUP_LIST, ["/data"]).size).toBe(0);
  });

  it("compares rows by the folder each opens", () => {
    const before = withRows(["/mnt/usb"]);
    const after = addRow(before, here, APP_BACKUP_LIST, "/mnt/usb/Upriv").groups;
    const landsAt = (path: string) => (path === "/mnt/usb" ? "/mnt/usb/Upriv" : path);
    expect(rowProblems(before[here.id], after[here.id], APP_BACKUP_LIST).size).toBe(0);
    expect(
      [...rowProblems(before[here.id], after[here.id], APP_BACKUP_LIST, [], landsAt)].map(
        ([number]) => number,
      ),
    ).toEqual([2, 1]);
    expect(
      rowProblems(before[here.id], after[here.id], APP_BACKUP_LIST, ["/mnt/usb/Upriv/"], landsAt)
        .size,
    ).toBe(2);
    expect(listDraftBlocks(before, after, APP_BACKUP_LIST, here.id, [], landsAt)).toBe(true);
    expect(listDraftBlocks(before, after, APP_BACKUP_LIST, here.id)).toBe(false);
  });

  it("sends no rows when only spaces core trims changed", () => {
    const before = withRows(["/mnt/a"]);
    const spaced = updateRow(before, here.id, 1, { name: " ", path: "/mnt/a " }, APP_BACKUP_LIST);
    expect(isEmptyListChanges(listChanges(before, spaced, APP_BACKUP_LIST))).toBe(true);
  });

  it("calls a row unsaved when a save would write it: new, renamed, or moved to another folder", () => {
    const before = withRows(["/mnt/a", "/mnt/b"]);
    const saved = before[here.id];
    const unsaved = (groups: DeviceGroups<"default_path">) =>
      groups[here.id].rows.filter((row) => rowUnsaved(saved, row)).map((row) => row.number);

    expect(unsaved(before)).toEqual([]);
    expect(unsaved(addRow(before, here, APP_BACKUP_LIST, "/mnt/c").groups)).toEqual([3]);
    expect(unsaved(updateRow(before, here.id, 1, { name: "USB" }, APP_BACKUP_LIST))).toEqual([1]);
    expect(unsaved(updateRow(before, here.id, 2, { path: "/mnt/d" }, APP_BACKUP_LIST))).toEqual([
      2,
    ]);
    // Spaces core trims, and a move, write nothing new for the row.
    expect(unsaved(updateRow(before, here.id, 1, { path: "/mnt/a " }, APP_BACKUP_LIST))).toEqual(
      [],
    );
    expect(unsaved(moveChoice(before, here, 1, -1, APP_BACKUP_LIST))).toEqual([]);
  });

  it("shows a removed row where it was, and Undo puts it back there", () => {
    const saved = withRows(["/mnt/a", "/mnt/b", "/mnt/c"]);
    const shown = (groups: DeviceGroups<"default_path">) =>
      displayChoices(saved[here.id], groups[here.id]).map(({ choice, removed }) =>
        removed ? `-${choice}` : choice,
      );
    expect(shown(saved)).toEqual([3, 2, 1, "default_path"]);
    const withoutMiddle = removeRow(saved, here.id, 2, APP_BACKUP_LIST);
    expect(shown(withoutMiddle)).toEqual([3, "-2", 1, "default_path"]);
    expect(shown(removeRow(withoutMiddle, here.id, 3, APP_BACKUP_LIST))).toEqual([
      "-3",
      "-2",
      1,
      "default_path",
    ]);

    const restored = restoreRow(withoutMiddle, saved, here.id, 2, APP_BACKUP_LIST);
    expect(restored[here.id].order).toEqual([3, 2, 1, "default_path"]);
    expect(isEmptyListChanges(listChanges(saved, restored, APP_BACKUP_LIST))).toBe(true);

    const withNew = addRow(
      removeRow(saved, here.id, 1, APP_BACKUP_LIST),
      here,
      APP_BACKUP_LIST,
      "/mnt/d",
    ).groups;
    expect(shown(withNew)).toEqual([4, 3, 2, "-1", "default_path"]);
    expect(restoreRow(withNew, saved, here.id, 1, APP_BACKUP_LIST)[here.id].order).toEqual([
      4,
      3,
      2,
      1,
      "default_path",
    ]);
  });
});

it("reports deferred device reconciliation independently of per-vault failures", () => {
  const pending = { deviceRegistryPending: true, unchangedVaults: ["notes"], keptFolders: [] };
  expect(parseListsSaved(pending)).toEqual(pending);
  expect(parseListsSaved({ deviceRegistryPending: "true" }).deviceRegistryPending).toBeFalsy();
});

it("puts every notice of one save in one message", () => {
  const t = (key: string, params?: Record<string, unknown>) =>
    params ? `${key}(${Object.values(params).join(",")})` : key;
  const saved = { deviceRegistryPending: true, unchangedVaults: ["notes"], keptFolders: ["/a"] };
  expect(listsSavedNotice(saved, t, (id) => id.toUpperCase())).toBe(
    "folder_list.toast.folder_kept(/a) folder_list.toast.registry_pending " +
      "folder_list.toast.vaults_unchanged(NOTES)",
  );
  expect(listsSavedNotice(NO_LISTS_SAVED, t, (id) => id)).toBeNull();
});
