import { describe, expect, it } from "vitest";
import {
  backupListSections,
  backupSectionSelection,
  backupsNotOnRecord,
  toggleBackupSection,
} from "../sections";
import type { BackupFolder } from "../types";
import {
  backupFixture as backup,
  backupFolderFixture as folder,
  deletingFixture,
  folderReadFixture as read,
} from "./fixtures";

const DATA = folder("data");
const F1 = folder("f1");
const IN_DATA = { folder: "data", status: "ok" } as const;
const IN_F1 = { folder: "f1", status: "ok" } as const;

describe("backupsNotOnRecord", () => {
  it("counts what this device's folders outside the data folder hold", () => {
    const here = { id: "desk", system: "linux" } as const;
    const others = (key: string) => backup(key, { onRecord: false });
    const reads = [
      read(DATA, { entries: [others("data/rotating/a.zip")] }),
      read(folder("f1", { path: "/mnt/usb", device: here }), {
        entries: [backup("f1/rotating/a.zip"), others("f1/rotating/b.zip")],
      }),
      read(folder("f2", { device: here }), { entries: [backup("f2/rotating/a.zip")] }),
      read(folder("f3", { device: { id: "laptop", system: "windows" } }), {
        entries: [others("f3/rotating/a.zip")],
      }),
      read(folder("f4", { device: here }), null, { error: new Error("io_error"), reading: false }),
    ];
    expect(backupsNotOnRecord(reads, "desk")).toEqual([{ folder: "/mnt/usb", count: 1 }]);
  });
});

describe("backupListSections", () => {
  /** The ids of the sections `reads` show. */
  const shown = (...args: Parameters<typeof backupListSections>) =>
    backupListSections(...args).map(({ id }) => id);

  it("lists the pinned backups before the rotating ones in each folder, in the order given", () => {
    const sections = backupListSections(
      [
        read(F1, { entries: [backup("f1/rotating/c.zip")] }),
        read(DATA, { entries: [backup("data/rotating/a.zip"), backup("data/saves/b.zip")] }),
      ],
      IN_F1,
    );
    expect(sections.map(({ id }) => id)).toEqual(["f1", "data"]);
    expect(sections[1].groups.map(({ pinned }) => pinned)).toEqual([true, false]);
    expect(sections[1].keys).toEqual(["data/saves/b.zip", "data/rotating/a.zip"]);
  });

  it("shows an empty folder only while it cannot be reached", () => {
    const gone = read(F1, { status: "missing" });
    expect(shown([read(DATA), gone], IN_DATA)).toEqual(["f1"]);
    expect(shown([read(DATA), read(F1)], IN_DATA)).toEqual([]);
  });

  it("shows an empty folder no record names only while the next backup goes there", () => {
    const unused: BackupFolder = folder("app-1", { recorded: false });
    const away = read(unused, { status: "missing" });
    expect(shown([read(DATA), away], IN_DATA)).toEqual([]);
    const sections = backupListSections([read(DATA), away], { folder: "app-1", status: "missing" });
    expect(sections).toMatchObject([{ id: "app-1", inUse: false, forgettable: false }]);
  });

  it("shows a folder on record before it answers, and one no record names only after", () => {
    const waiting = [read(F1, null), read(folder("data", { recorded: false }), null)];
    expect(backupListSections(waiting, null)).toMatchObject([
      { id: "f1", status: null, answers: false, forgettable: false, reading: true, keys: [] },
    ]);
  });

  it("shows a folder whose call failed, with why", () => {
    const error = new Error("io_error");
    const sections = backupListSections([read(DATA, null, { error, reading: false })], IN_DATA);
    expect(sections).toMatchObject([{ id: "data", error, status: null, forgettable: false }]);
  });

  it("offers Forget only for a folder on record that does not answer", () => {
    const one = (status: "ok" | "missing", recorded: boolean) =>
      backupListSections(
        [read(folder("f1", { recorded }), { status, entries: [backup("f1/rotating/a.zip")] })],
        IN_DATA,
      )[0].forgettable;
    expect(one("missing", true)).toBe(true);
    expect(one("missing", false)).toBe(false);
    expect(one("ok", true)).toBe(false);
  });

  it("marks the folder in use once it is known to take a backup", () => {
    const reads = [
      read(F1, { entries: [backup("f1/rotating/a.zip")] }),
      read(DATA, { entries: [backup("data/rotating/a.zip")] }),
    ];
    const marks = (...args: Parameters<typeof backupListSections>) =>
      backupListSections(...args).map(({ inUse, notInUse }) => [inUse, notInUse]);
    // Until core says, the one used last is taken to be it.
    expect(marks(reads, null)).toEqual([
      [false, false],
      [false, false],
    ]);
    expect(marks(reads, IN_F1)).toEqual([
      [true, false],
      [false, false],
    ]);
    // The default folder never reads as one Upriv no longer writes to.
    expect(marks(reads, IN_DATA)).toEqual([
      [false, true],
      [true, false],
    ]);
  });

  it("says why the folder in use cannot take the next backup, though it answers", () => {
    const full = { folder: "f1", status: "no_room" } as const;
    const [section] = backupListSections(
      [read(F1, { entries: [backup("f1/rotating/a.zip")] })],
      full,
    );
    expect(section).toMatchObject({
      status: "no_room",
      answers: true,
      inUse: false,
      notInUse: false,
      forgettable: false,
    });
  });

  it("shows a folder that holds only zips whose delete did not finish", () => {
    const unfinished = deletingFixture("f1/rotating/20260101000000-notes.zip");
    const sections = backupListSections([read(DATA), read(F1, { deleting: [unfinished] })], IN_F1);
    expect(sections).toMatchObject([{ id: "f1", keys: [], deleting: [unfinished] }]);
  });

  it("shows a folder whose zips are all a newer Upriv's or failed to read, with their counts", () => {
    const sections = backupListSections(
      [read(DATA, { tooNewCount: 2 }), read(F1, { unreadableCount: 1 })],
      IN_DATA,
    );
    expect(sections).toMatchObject([
      { id: "data", keys: [], tooNewCount: 2, unreadableCount: 0 },
      { id: "f1", keys: [], status: "ok", tooNewCount: 0, unreadableCount: 1 },
    ]);
  });
});

describe("section selection", () => {
  it("selects a whole section and clears it again", () => {
    const keys = ["data/rotating/a.zip", "data/rotating/b.zip"];
    const all = toggleBackupSection(new Set(), keys);
    expect(backupSectionSelection(keys, all)).toBe("all");
    expect(backupSectionSelection(keys, new Set(["data/rotating/a.zip"]))).toBe("some");
    expect(backupSectionSelection(keys, toggleBackupSection(all, keys))).toBe("none");
  });
});
