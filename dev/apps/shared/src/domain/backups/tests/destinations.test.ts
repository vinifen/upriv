import { describe, expect, it } from "vitest";
import type { ListTranslate } from "../../folder-lists";
import { backupDestinationLabels, backupMoveDestinations, backupsMovedInto } from "../destinations";
import type { BackupDestination, VaultBackupEntry, VaultBackupSection } from "../types";

const t: ListTranslate = (key, params) => {
  if (key === "folder_list.row.unnamed") return `Folder ${params?.number}`;
  if (key === "folder_list.choice.default_path") return "Default path";
  throw new Error(`unexpected ${key}`);
};

function row(number: number, folder: string, name = ""): BackupDestination {
  return { path: `${folder}/upriv-backups/notes`, choice: { kind: "row", number, name }, folder };
}

const DEFAULT_PATH: BackupDestination = {
  path: "/home/ana/Upriv/upriv-backups/notes",
  choice: { kind: "fixed", choice: "default_path" },
  folder: null,
};

/** The section of the folder `path`, holding a backup of each key. */
function section(path: string, keys: string[]): VaultBackupSection {
  return {
    folder: "data",
    kind: "default_path",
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
  const drive = row(1, "/media/~/USB");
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
  it("names each folder as the lists do", () => {
    expect(
      backupDestinationLabels(
        [row(1, "/media/~/USB"), row(2, "/mnt/nas", "Office NAS"), DEFAULT_PATH],
        t,
      ),
    ).toEqual(["Folder 1", "Office NAS", "Default path"]);
  });

  it("tells folders of the same name apart by the end of the folder the person added", () => {
    expect(
      backupDestinationLabels(
        [row(1, "/media/~/USB disk/"), row(1, "E:\\Backups"), row(2, "/mnt/nas"), DEFAULT_PATH],
        t,
      ),
    ).toEqual(["Folder 1 · USB disk", "Folder 1 · Backups", "Folder 2", "Default path"]);
  });

  it("shows a phone's folder by its name, never its address", () => {
    const tree = "content://com.android.externalstorage.documents/tree";
    expect(
      backupDestinationLabels(
        [row(1, `${tree}/primary%3ADownload%2FCopies`), row(1, `${tree}/1234-5678%3A`)],
        t,
      ),
    ).toEqual(["Folder 1 · Copies", "Folder 1 · 1234-5678"]);
  });

  it("keeps the default path's name beside a folder the person named the same", () => {
    expect(backupDestinationLabels([row(1, "/mnt/nas", "Default path"), DEFAULT_PATH], t)).toEqual([
      "Default path · nas",
      "Default path",
    ]);
  });
});
