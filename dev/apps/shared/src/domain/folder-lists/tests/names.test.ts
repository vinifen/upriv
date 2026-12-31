import { describe, expect, it } from "vitest";
import {
  isEmptyListChanges,
  listChanges,
  parseDeviceGroups,
  sentGroups,
  setRowPath,
  addRow,
  nameNewRows,
  renameRow,
  rowUnsaved,
  APP_BACKUP_LIST,
  ROW_NAME_MAX_CHARS,
  type AppBackupChoice,
  type DeviceGroups,
  type FolderNameStatus,
  type HereDevice,
} from "..";
import { namedGroups } from "../names";

const HERE: HereDevice = { id: "a".repeat(32), system: "linux" };
const DRIVE = "/mnt/ssd";
/** The list's copy, written before another list gave the folder its name. */
const SAVED: DeviceGroups<AppBackupChoice> = {
  [HERE.id]: {
    system: "linux",
    order: [1, "default"],
    next_number: 2,
    rows: [{ number: 1, name: "Old copy", path: DRIVE, id: "f".repeat(32) }],
  },
};

const says = (text: string | null, suggested: string | null = null): FolderNameStatus => ({
  text,
  locked: null,
  suggested,
});
/** Every path but the drive's is a check still running. */
const folder = (status: FolderNameStatus) => (path: string) => (path === DRIVE ? status : null);

const row = (groups: DeviceGroups<AppBackupChoice>, number = 1) => {
  const found = groups[HERE.id].rows.find((candidate) => candidate.number === number);
  if (!found) throw new Error(`no row ${number}`);
  return found;
};
const shown = (groups: DeviceGroups<AppBackupChoice>, status: FolderNameStatus) =>
  row(namedGroups(groups, HERE.id, folder(status))).name;
const rename = (name: string, status: FolderNameStatus | null, from = SAVED) =>
  renameRow(from, SAVED, HERE.id, 1, name, APP_BACKUP_LIST, status);

describe("the name a card shows", () => {
  it("is the folder's, for every list that leads there, whatever each copy says", () => {
    const other = { [HERE.id]: { ...SAVED[HERE.id], rows: [{ ...row(SAVED), name: "" }] } };
    expect(shown(SAVED, says("Black SSD"))).toBe("Black SSD");
    expect(shown(other, says("Black SSD"))).toBe("Black SSD");
    // A name taken off in the folder is taken off in every list.
    expect(shown(SAVED, says(""))).toBe("");
  });

  it("is the list's copy while the folder says nothing", () => {
    expect(shown(SAVED, says(null, "Suggested"))).toBe("Old copy");
    expect(row(namedGroups(SAVED, HERE.id, () => null)).name).toBe("Old copy");
    expect(namedGroups(SAVED, null, () => says("Black SSD"))).toBe(SAVED);
  });

  it("is the one the person typed, over the folder's", () => {
    expect(shown(rename("Blue SSD", says("Black SSD")), says("Black SSD"))).toBe("Blue SSD");
    expect(shown(rename("", says("Black SSD")), says("Black SSD"))).toBe("");
  });
});

describe("a name that is not saved", () => {
  it("is only the one the person typed: a copy the folder corrects changes nothing", () => {
    const corrected = namedGroups(SAVED, HERE.id, folder(says("Black SSD")));
    expect(rowUnsaved(SAVED[HERE.id], row(corrected))).toBe(false);
    expect(isEmptyListChanges(listChanges(SAVED, SAVED, APP_BACKUP_LIST))).toBe(true);
    expect(rowUnsaved(SAVED[HERE.id], row(rename("Blue SSD", says("Black SSD"))))).toBe(true);
  });

  it("goes once the shown name is typed back", () => {
    const typed = rename("Blue SSD", says("Black SSD"));
    const back = rename("Black SSD", says("Black SSD"), typed);
    expect(rowUnsaved(SAVED[HERE.id], row(back))).toBe(false);
    expect(isEmptyListChanges(listChanges(SAVED, back, APP_BACKUP_LIST))).toBe(true);
    // With a folder that says nothing, the shown name is the list's copy.
    expect(rename("Old copy", null, rename("New", null))).toEqual(SAVED);
  });

  it("is saved even when it is the list's old copy: the folder says another", () => {
    const typed = rename("Old copy", says("Black SSD"));
    expect(listChanges(SAVED, typed, APP_BACKUP_LIST).groups[HERE.id].renamed).toEqual([1]);
  });
});

describe("the name of a folder just added", () => {
  const added = addRow(SAVED, HERE, APP_BACKUP_LIST, DRIVE).groups;
  const named = (status: FolderNameStatus, groups = added) =>
    nameNewRows(groups, SAVED, HERE.id, folder(status), APP_BACKUP_LIST);

  it("is the folder's own, else the one suggested, and waits for the check", () => {
    expect(row(named(says("Black SSD", "KNUP")), 2).name).toBe("Black SSD");
    expect(row(named(says(null, "KNUP")), 2).name).toBe("KNUP");
    expect(nameNewRows(added, SAVED, HERE.id, () => null, APP_BACKUP_LIST)).toBe(added);
    expect(named(says(null))).toBe(added);
  });

  it("follows another folder, and settles", () => {
    const first = named(says("Black SSD"));
    expect(named(says("Black SSD"), first)).toBe(first);
    const moved = setRowPath(first, HERE.id, 2, "/mnt/blue", APP_BACKUP_LIST);
    const again = nameNewRows(moved, SAVED, HERE.id, () => says("Blue"), APP_BACKUP_LIST);
    expect(row(again, 2).name).toBe("Blue");
  });

  it("never takes the place of what the person typed, an empty name too", () => {
    for (const name of ["Mine", ""]) {
      const typed = renameRow(added, SAVED, HERE.id, 2, name, APP_BACKUP_LIST, says("Black SSD"));
      expect(named(says("Black SSD"), typed)).toBe(typed);
      expect(row(typed, 2).name).toBe(name);
    }
  });

  it("never touches a row that was saved", () => {
    expect(row(named(says("Black SSD"))).name).toBe("Old copy");
  });
});

describe("names on the way to core", () => {
  it("say which rows the person named, beside the rows", () => {
    const typed = rename("Blue SSD", says("Black SSD"));
    expect(listChanges(SAVED, typed, APP_BACKUP_LIST).groups[HERE.id]).toEqual({
      rows: [{ ...row(SAVED), name: "Blue SSD" }],
      renamed: [1],
    });
    const erased = rename("", says("Black SSD"));
    expect(listChanges(SAVED, erased, APP_BACKUP_LIST).groups[HERE.id].renamed).toEqual([1]);
  });

  it("send the name a new row starts with, and none for a new row without one", () => {
    const changed = (name: string) =>
      listChanges(
        SAVED,
        nameNewRows(
          addRow(SAVED, HERE, APP_BACKUP_LIST, "/mnt/blue").groups,
          SAVED,
          HERE.id,
          () => says(null, name),
          APP_BACKUP_LIST,
        ),
        APP_BACKUP_LIST,
      ).groups[HERE.id].renamed;
    expect(changed("KNUP")).toEqual([2]);
    expect(changed("")).toBeUndefined();
  });

  it("send no name of a row that only moved to another folder", () => {
    const moved = setRowPath(SAVED, HERE.id, 1, "/mnt/blue", APP_BACKUP_LIST);
    expect(listChanges(SAVED, moved, APP_BACKUP_LIST).groups[HERE.id].renamed).toBeUndefined();
  });

  it("leave the draft's mark out of whole settings, which a draft read again keeps", () => {
    const typed = rename("Blue SSD", null);
    expect(row(parseDeviceGroups(typed, APP_BACKUP_LIST)).renamed).toBe(true);
    expect(row(sentGroups(typed))).toEqual({ ...row(SAVED), name: "Blue SSD" });
  });

  it("are cut at the longest name a folder keeps", () => {
    expect(row(rename("x".repeat(ROW_NAME_MAX_CHARS + 9), null)).name).toHaveLength(
      ROW_NAME_MAX_CHARS,
    );
  });
});
