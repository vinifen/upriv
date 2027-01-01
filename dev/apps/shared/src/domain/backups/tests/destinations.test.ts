import { describe, expect, it } from "vitest";
import type { ListTranslate } from "../../folder-lists";
import { backupDestinationLabels, backupMoveDestinations, backupsMovedInto } from "../destinations";
import type { BackupDestination, VaultBackupEntry, VaultBackupSection } from "../types";

const t: ListTranslate = (key, params) => {
  if (key === "folder_list.row.unnamed_at") return `Folder ${params?.place} (${params?.path})`;
  if (key === "folder_list.choice.default") return "Default folder";
  throw new Error(`unexpected ${key}`);
};

/** The first row of a list. */
function row(folder: string, name = ""): BackupDestination {
  return {
    path: `${folder}/upriv-backups/notes`,
    choice: { kind: "row", number: 1, place: 1, name, path: folder },
    folder,
  };
}

const DEFAULT_PATH: BackupDestination = {
  path: "/home/ana/Upriv/upriv-backups/notes",
  choice: { kind: "fixed", choice: "default" },
  folder: null,
};

/** The section of the folder `path`, holding a backup of each key. */
function section(path: string, keys: string[]): VaultBackupSection {
  return {
    folder: "data",
    kind: "default",
    path,
    device: null,
    status: "ok",
    entries: keys.map((key) => ({ key }) as VaultBackupEntry),
    deleting: [],
    tooNewCount: 0,
    unreadableCount: 0,
  };
}

describe("backupMoveDestinations", () => {
  const drive = row("/media/~/USB");
  const sections = [
    section(DEFAULT_PATH.path, ["data/rotating/a.zip", "data/saves/b.zip"]),
    section(drive.path, ["f2/rotating/c.zip"]),
  ];

  it("offers a folder only while it takes one of the chosen backups", () => {
    const offered = (keys: string[]) =>
      backupMoveDestinations([drive, DEFAULT_PATH], keys, sections).map(({ path }) => path);
    expect(offered(["data/rotating/a.zip"])).toEqual([drive.path]);
    expect(offered(["data/saves/b.zip", "f2/rotating/c.zip"])).toEqual([
      drive.path,
      DEFAULT_PATH.path,
    ]);
    expect(offered([])).toEqual([]);
  });

  it("offers nothing when the one folder set up holds them all, or none is set up", () => {
    expect(backupMoveDestinations([DEFAULT_PATH], ["data/rotating/a.zip"], sections)).toEqual([]);
    expect(backupMoveDestinations([], ["data/rotating/a.zip"], sections)).toEqual([]);
  });

  it("offers nothing for a backup the list does not show", () => {
    expect(
      backupMoveDestinations([drive, DEFAULT_PATH], ["data/rotating/gone.zip"], sections),
    ).toEqual([]);
  });

  it("leaves out of a move the backups the folder already holds", () => {
    expect(
      backupsMovedInto(drive.path, ["data/rotating/a.zip", "f2/rotating/c.zip"], sections),
    ).toEqual(["data/rotating/a.zip"]);
  });
});

describe("backupDestinationLabels", () => {
  it("names each folder by its name, or by its place and path while it has none", () => {
    // The vault's list and the app's each have a first row.
    expect(
      backupDestinationLabels(
        [row("/media/~/USB"), row("/mnt/a"), row("/mnt/nas", "Office NAS"), DEFAULT_PATH],
        t,
      ),
    ).toEqual(["Folder 1 (/media/~/USB)", "Folder 1 (/mnt/a)", "Office NAS", "Default folder"]);
  });

  it("tells folders of the same name apart by the end of the folder the person added", () => {
    expect(
      backupDestinationLabels(
        [row("/media/~/USB disk/", "Copies"), row("E:\\Backups", "Copies"), DEFAULT_PATH],
        t,
      ),
    ).toEqual(["Copies · USB disk", "Copies · Backups", "Default folder"]);
  });

  it("shows a phone's folder by its name, never its address", () => {
    const tree = "content://com.android.externalstorage.documents/tree";
    expect(
      backupDestinationLabels(
        [
          row(`${tree}/primary%3ADownload%2FCopies`, "Copies"),
          row(`${tree}/1234-5678%3A`, "Copies"),
        ],
        t,
      ),
    ).toEqual(["Copies · Copies", "Copies · 1234-5678"]);
  });

  it("keeps the default folder's name beside a folder the person named the same", () => {
    expect(backupDestinationLabels([row("/mnt/nas", "Default folder"), DEFAULT_PATH], t)).toEqual([
      "Default folder · nas",
      "Default folder",
    ]);
  });
});
