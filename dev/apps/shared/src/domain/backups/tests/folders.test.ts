import { describe, expect, it } from "vitest";
import {
  answeredBackupFolder,
  backupFolderTitles,
  backupFoldersToAsk,
  backupKeyFolder,
  backupMoveFolders,
  backupsMovedInto,
} from "../folders";
import { backupFolderFixture as folder, folderReadFixture } from "./fixtures";

const t = (key: string) => key;

describe("backupFoldersToAsk", () => {
  const known = {
    folders: [
      folder("app-1", { recorded: false }),
      folder("data", { recorded: false }),
      folder("f1"),
      folder("vault-2", { recorded: false }),
      folder("vault-3", { recorded: false }),
    ],
    order: ["vault-2", "vault-3", "app-1", "data"],
  };
  const asked = (inUse: string | null) =>
    backupFoldersToAsk(known, inUse).map(({ folder: key }) => key);

  it("asks the one used last, the default folder, and those on record", () => {
    expect(asked(null)).toEqual(["app-1", "data", "f1"]);
  });

  it("asks the folder in use too, in its place", () => {
    expect(asked("vault-3")).toEqual(["app-1", "data", "f1", "vault-3"]);
    expect(asked("data")).toEqual(asked(null));
  });
});

describe("answeredBackupFolder", () => {
  const usb = folder("f1", { path: "/mnt/old/upriv-backups/notes", name: "Old name" });
  const answer = (patch: object) =>
    answeredBackupFolder(usb, folderReadFixture(usb, patch).listing);

  it("takes where the folder answered and the name it holds", () => {
    expect(answer({ path: "/mnt/new/upriv-backups/notes", name: "Travel drive" })).toEqual({
      ...usb,
      path: "/mnt/new/upriv-backups/notes",
      name: "Travel drive",
    });
  });

  it("keeps what the lists say of a folder that told neither, and drops a name it has no more", () => {
    expect(answeredBackupFolder(usb, null)).toBe(usb);
    expect(answer({ path: "", name: null })).toEqual(usb);
    expect(answer({ name: "" }).name).toBe("");
  });
});

describe("backupFolderTitles", () => {
  const titles = (folders: ReturnType<typeof folder>[], shownPath?: (path: string) => string) => [
    ...backupFolderTitles(folders, t, shownPath).values(),
  ];

  it("calls a folder by its name, and the default folder by its label when it has none", () => {
    expect(
      titles([
        folder("f1", { name: " Travel drive " }),
        folder("data"),
        folder("vault-1", { name: "Home" }),
      ]),
    ).toEqual(["Travel drive", "folder_list.choice.default", "Home"]);
    expect(titles([folder("data", { name: "Desk" })])).toEqual(["Desk"]);
  });

  it("tells a folder with no name by the one the person chose", () => {
    const unnamed = (path: string) => titles([folder("f1", { path })]);
    expect(unnamed("/media/ana/USB/upriv-backups/notes")).toEqual(["modal.backup.title · USB"]);
    expect(unnamed("E:\\upriv-backups\\notes")).toEqual(["modal.backup.title · E:"]);
    // A list row can be an `upriv-backups` itself, and a path can have nothing before it.
    expect(unnamed("/upriv-backups/notes")).toEqual(["modal.backup.title · upriv-backups"]);
  });

  it("says where the folders of one name are, but for the default folder", () => {
    expect(
      titles([
        folder("f1", { name: "USB", path: "/media/one/upriv-backups/notes" }),
        folder("f2", { name: "USB", path: "/media/two/upriv-backups/notes" }),
        folder("data", { name: "USB" }),
      ]),
    ).toEqual(["USB · one", "USB · two", "USB"]);
  });

  it("names the place as the screen shows paths", () => {
    const tree = folder("f1", { path: "/upriv-saf-tree/k1/upriv-backups/notes" });
    expect(titles([tree], () => "Memory card/Copies/upriv-backups/notes")).toEqual([
      "modal.backup.title · Copies",
    ]);
  });
});

describe("moves", () => {
  const KEYS = ["data/rotating/a.zip", "f1/saves/b.zip"];

  it("takes a backup key apart from its folder", () => {
    expect(KEYS.map(backupKeyFolder)).toEqual(["data", "f1"]);
  });

  it("takes only what the folder does not hold yet", () => {
    expect(backupsMovedInto("f1", KEYS)).toEqual(["data/rotating/a.zip"]);
  });

  it("offers the folders of the lists that can take one of them, in their order", () => {
    expect(backupMoveFolders(["f1", "app-2", "data"], KEYS)).toEqual(["f1", "app-2", "data"]);
    expect(backupMoveFolders(["f1", "data"], [KEYS[0]])).toEqual(["f1"]);
    expect(backupMoveFolders(["data"], [KEYS[0]])).toEqual([]);
  });
});
