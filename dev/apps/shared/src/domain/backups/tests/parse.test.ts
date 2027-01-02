import { describe, expect, it } from "vitest";
import { RpcError } from "../../core-rpc/errors";
import {
  parseBackupDeleteOutcome,
  parseBackupEntry,
  parseBackupFolderInUse,
  parseBackupFolderListing,
  parseBackupFolders,
  parseBackupExported,
  parseBackupWritten,
  parseBackupsFollowed,
} from "../parse";

const DESK = "3f9c2a7d4e1b8c6f0a2d4e6f8a1b3c5d";

const WIRE_ENTRY = {
  key: "f1/saves/Trip.zip",
  stamp: "20260528120000",
  fileName: "Trip.zip",
  name: "Trip",
  vaultId: "notes",
  createdAt: "2026-05-28T12:00:00.000Z",
  sizeBytes: 10,
  pinned: true,
  path: "/mnt/usb/upriv-backups/notes/saves/Trip.zip",
  weakerUnlock: true,
  strongerUnlock: false,
  differentPassword: true,
  onRecord: true,
  nameRoom: { units: 202, bytes: 221 },
};

describe("parseBackupsFollowed", () => {
  it("names the folders that still wait for the new name", () => {
    expect(parseBackupsFollowed({ waiting: ["/mnt/usb/upriv-backups/notes", 3] })).toEqual([
      "/mnt/usb/upriv-backups/notes",
    ]);
    expect(() => parseBackupsFollowed({})).toThrow(RpcError);
  });
});

describe("parseBackupFolders", () => {
  const USB = {
    folder: "f1",
    path: "/mnt/usb/upriv-backups/notes",
    name: "USB",
    device: { id: DESK, system: "linux" },
    recorded: true,
  };

  it("keeps each folder with its device, and the order of the lists", () => {
    const data = { folder: "data", path: "/d/upriv-backups/notes", name: "", recorded: false };
    expect(
      parseBackupFolders({ folders: [USB, { ...data, device: null }], order: ["f1", "data"] }),
    ).toEqual({ folders: [USB, { ...data, device: null }], order: ["f1", "data"] });
  });

  it("refuses an answer without folders or an order, or a folder without its key", () => {
    for (const raw of [
      null,
      { folders: [USB] },
      { order: [] },
      { folders: [{ ...USB, folder: "" }], order: [] },
      { folders: [USB], order: [3] },
    ]) {
      expect(() => parseBackupFolders(raw)).toThrow(RpcError);
    }
  });
});

describe("parseBackupFolderInUse", () => {
  it("reads which folder takes the next backup and whether it can", () => {
    expect(parseBackupFolderInUse({ folder: "app-1", status: "no_room" })).toEqual({
      folder: "app-1",
      status: "no_room",
    });
    expect(parseBackupFolderInUse({ folder: "data", status: "melted" }).status).toBe("other");
    expect(() => parseBackupFolderInUse({ status: "ok" })).toThrow(RpcError);
  });
});

describe("parseBackupFolderListing", () => {
  const ANSWER = {
    folder: "f1",
    path: "/mnt/usb/upriv-backups/notes",
    name: "USB",
    status: "ok",
    entries: [WIRE_ENTRY],
    deleting: [],
    tooNewCount: 2,
    unreadableCount: 1,
  };

  it("keeps the folder with its state, its name, its zips, and what it only counts", () => {
    expect(parseBackupFolderListing(ANSWER)).toEqual(ANSWER);
    const bare = { ...ANSWER, name: null, tooNewCount: undefined, unreadableCount: -1 };
    expect(parseBackupFolderListing(bare)).toEqual({
      ...ANSWER,
      name: null,
      tooNewCount: 0,
      unreadableCount: 0,
    });
  });

  it("keeps the zips whose delete did not finish apart, a mode it does not know read as keys", () => {
    const row = {
      key: "data/rotating/20260527120000-notes.zip",
      fileName: "20260527120000-notes.zip",
      name: "",
      pinned: false,
      sizeBytes: 7,
      mode: "all",
    };
    const other = { ...row, key: "data/rotating/x.zip", mode: "shred" };
    const listing = parseBackupFolderListing({ ...ANSWER, entries: [], deleting: [row, other] });
    expect(listing.entries).toEqual([]);
    expect(listing.deleting).toEqual([row, { ...other, mode: "keys" }]);
    expect(() => parseBackupFolderListing({ ...ANSWER, deleting: [{ mode: "keys" }] })).toThrow(
      RpcError,
    );
  });

  it("reads an unknown state as other", () => {
    expect(parseBackupFolderListing({ ...ANSWER, status: "melted" }).status).toBe("other");
  });

  it("refuses an answer without its lists or its folder, or an entry without a key", () => {
    for (const raw of [
      null,
      { ...ANSWER, folder: undefined },
      { ...ANSWER, entries: undefined },
      { ...ANSWER, deleting: undefined },
      { ...ANSWER, entries: [{ stamp: "1" }] },
    ]) {
      expect(() => parseBackupFolderListing(raw)).toThrow(RpcError);
    }
  });
});

describe("parseBackupEntry", () => {
  it("reads a name room that is not two counts as none", () => {
    const room = (nameRoom: unknown) => parseBackupEntry({ ...WIRE_ENTRY, nameRoom }).nameRoom;
    expect(room({ units: 0, bytes: 227 })).toEqual({ units: 0, bytes: 227 });
    expect(room(undefined)).toBeNull();
    expect(room({ units: -1, bytes: 227 })).toBeNull();
    expect(room({ units: 1.5, bytes: 227 })).toBeNull();
    expect(room({ units: 12 })).toBeNull();
  });
});

describe("parseBackupExported", () => {
  it("reads how many damaged parts went in, none when core sends no count", () => {
    const written = { path: "/media/usb/Trip-backup.zip", size: 10 };
    expect(parseBackupExported({ ...written, partsDamaged: 2 }).partsDamaged).toBe(2);
    expect(parseBackupExported(written)).toEqual({ ...written, partsDamaged: 0 });
  });

  it("refuses an answer with no path or no size", () => {
    for (const answer of [{ size: 10 }, { path: "/media/usb/a.zip" }, null]) {
      expect(() => parseBackupExported(answer)).toThrow("backup_export: expected");
    }
  });
});

describe("parseBackupWritten", () => {
  it("says when the backup went to another folder than the last one", () => {
    const written = parseBackupWritten({
      backup: WIRE_ENTRY,
      switched: {
        list: "backup_folder",
        vault: "notes",
        to: { kind: "fixed", choice: "default" },
        skipped: {
          choice: { kind: "row", number: 1, place: 1, name: "USB", path: "/mnt/USB" },
          reason: "missing",
        },
      },
    });
    expect(written.backup.key).toBe(WIRE_ENTRY.key);
    expect(written.switched?.to).toEqual({ kind: "fixed", choice: "default" });
    expect(written.switched?.skipped?.reason).toBe("missing");
    expect(written.outsideBackups).toBe(false);
  });

  it("says when zips of the vault are recorded outside the data folder", () => {
    const written = parseBackupWritten({
      backup: WIRE_ENTRY,
      switched: null,
      outsideBackups: true,
    });
    expect(written.outsideBackups).toBe(true);
    expect(parseBackupWritten({ backup: WIRE_ENTRY, outsideBackups: "yes" }).outsideBackups).toBe(
      false,
    );
  });
});

describe("parseBackupDeleteOutcome", () => {
  it("keeps the count and the folders that did not answer", () => {
    expect(parseBackupDeleteOutcome({ removed: 2, keptFolders: ["/mnt/usb", 3] })).toEqual({
      removed: 2,
      keptFolders: ["/mnt/usb"],
    });
    expect(parseBackupDeleteOutcome({})).toEqual({ removed: 0, keptFolders: [] });
    expect(() => parseBackupDeleteOutcome(null)).toThrow(RpcError);
  });
});
