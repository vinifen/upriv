import { describe, expect, it } from "vitest";
import { folderWorks, inheritedUse, listUse } from "../use";
import {
  APP_BACKUP_LIST,
  APP_UNLOCKED_LIST,
  type AppBackupChoice,
  type AppUnlockedChoice,
  type DeviceGroups,
} from "../types";
import { NO_FOLDER_NAME, type FolderStatus, type FolderStatusDetails } from "../status";

const HERE = "a".repeat(32);
const t = (key: string, params?: Record<string, string | number>) =>
  params ? `${key} ${JSON.stringify(params)}` : key;

const DETAILS: FolderStatusDetails = {
  freeBytes: 1_000,
  openVaults: [],
  plainLeft: 0,
  noEncryptedFolder: false,
  zips: 0,
  zipBytes: 0,
  nextZipBytes: null,
  cloud: false,
};

function answered(details: Partial<FolderStatusDetails> = {}): FolderStatus {
  return {
    state: "ok",
    foundAt: null,
    details: { ...DETAILS, ...details },
    name: NO_FOLDER_NAME,
  };
}

const AWAY: FolderStatus = {
  state: "missing",
  foundAt: null,
  details: null,
  name: NO_FOLDER_NAME,
};

const ROWS = [
  { number: 1, name: "Black", path: "/media/black" },
  { number: 2, name: "", path: "/media/blue" },
];

describe("folderWorks", () => {
  it("says nothing while a check runs or could not run", () => {
    expect(folderWorks(null)).toBeNull();
    expect(folderWorks(undefined)).toBeNull();
  });

  it("follows the folder's answer", () => {
    expect(folderWorks(answered())).toBe(true);
    expect(folderWorks({ ...AWAY, state: "ok" })).toBe(true);
    expect(folderWorks(AWAY)).toBe(false);
  });

  it("knows a drive with no room for the next backup", () => {
    expect(folderWorks(answered({ nextZipBytes: 1_001 }))).toBe(false);
    expect(folderWorks(answered({ nextZipBytes: 1_000 }))).toBe(true);
    expect(folderWorks(answered({ nextZipBytes: 1_001, freeBytes: null }))).toBe(true);
  });

  it("lets only a plain-text vault use exFAT and FAT", () => {
    const fat = answered({ noEncryptedFolder: true });
    expect(folderWorks(fat, "plain")).toBe(true);
    expect(folderWorks(fat, "encrypted")).toBe(false);
    expect(folderWorks(fat, "any")).toBeNull();
  });
});

describe("listUse", () => {
  const works = (answers: Record<string, boolean | null>) => (path: string) =>
    answers[path] ?? null;

  it("takes the first folder that works, down to the fixed choice", () => {
    const order = [1, 2, "default"] as const;
    expect(listUse(order, ROWS, works({ "/media/black": true }))).toEqual({
      state: "found",
      choice: 1,
    });
    expect(listUse(order, ROWS, works({ "/media/black": false, "/media/blue": false }))).toEqual({
      state: "found",
      choice: "default",
    });
  });

  it("waits for a check above the next that works", () => {
    expect(listUse([1, 2], ROWS, works({ "/media/blue": true }))).toEqual({ state: "checking" });
  });

  it("passes a row with no folder yet", () => {
    const rows = [{ number: 1, name: "", path: " " }, ROWS[1]];
    expect(listUse([1, 2], rows, works({ "/media/blue": true }))).toEqual({
      state: "found",
      choice: 2,
    });
  });

  it("follows the app's list behind As App settings", () => {
    const order = ["inherit", "default"] as const;
    expect(listUse(order, [], works({}), { state: "found", choice: 1 })).toEqual({
      state: "found",
      choice: "inherit",
    });
    expect(listUse(order, [], works({}), { state: "checking" })).toEqual({ state: "checking" });
    expect(listUse(order, [], works({}), { state: "none" })).toEqual({
      state: "found",
      choice: "default",
    });
  });
});

describe("inheritedUse", () => {
  const groups: DeviceGroups<AppBackupChoice> = {
    [HERE]: { system: "linux", order: [1, 2, "default"], next_number: 3, rows: ROWS },
  };
  const app = { groups, policy: APP_BACKUP_LIST };
  const fixed = () => "/data/upriv-backups";

  it("names the first folder of the app's list", () => {
    expect(inheritedUse({ ...app, used: 1 }, HERE, fixed, t)).toEqual({
      description: 'folder_list.choice.inherit_now {"choice":"Black"}',
      now: null,
      folder: "/media/black",
    });
    expect(inheritedUse({ ...app, used: null }, HERE, fixed, t).folder).toBe("/media/black");
  });

  it("names the one in use when the first is away", () => {
    expect(inheritedUse({ ...app, used: "default" }, HERE, fixed, t)).toEqual({
      description: 'folder_list.choice.inherit_now {"choice":"Black"}',
      now: 'folder_list.choice.inherit_used {"choice":"folder_list.choice.default"}',
      folder: "/data/upriv-backups",
    });
  });

  it("says when the app's list has no folder", () => {
    const none: DeviceGroups<AppUnlockedChoice> = {};
    expect(
      inheritedUse({ groups: none, policy: APP_UNLOCKED_LIST, used: null }, HERE, () => null, t),
    ).toEqual({ description: "folder_list.choice.inherit_empty", now: null, folder: null });
  });
});
