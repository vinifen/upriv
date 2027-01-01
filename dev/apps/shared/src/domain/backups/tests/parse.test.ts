import { describe, expect, it } from "vitest";
import { RpcError } from "../../core-rpc/errors";
import {
  parseBackupDeleteOutcome,
  parseBackupDestinations,
  parseBackupEntry,
  parseBackupListing,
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
  saved: true,
  path: "/mnt/usb/upriv-backups/notes/saves/Trip.zip",
  weakerUnlock: true,
  strongerUnlock: false,
  differentPassword: true,
  onRecord: true,
  nameRoom: { units: 202, bytes: 230 },
};

describe("parseBackupsFollowed", () => {
  it("names the folders that still wait for the new name", () => {
    expect(parseBackupsFollowed({ waiting: ["/mnt/usb/upriv-backups/notes", 3] })).toEqual([
      "/mnt/usb/upriv-backups/notes",
    ]);
    expect(() => parseBackupsFollowed({})).toThrow(RpcError);
  });
});

describe("parseBackupListing", () => {
  it("keeps each folder with its state and its zips", () => {
    const listing = parseBackupListing({
      sections: [
        {
          folder: "f1",
          kind: "in_use",
          path: "/mnt/usb/upriv-backups/notes",
          device: { id: DESK, system: "linux" },
          status: "ok",
          entries: [WIRE_ENTRY],
        },
        {
          folder: "data",
          kind: "default",
          path: "/d",
          device: null,
          status: "ok",
          entries: [],
          tooNewCount: 2,
          unreadableCount: 1,
        },
      ],
    });
    expect(listing.sections[0]).toEqual({
      folder: "f1",
      kind: "in_use",
      path: "/mnt/usb/upriv-backups/notes",
      device: { id: DESK, system: "linux" },
      status: "ok",
      entries: [WIRE_ENTRY],
      deleting: [],
      tooNewCount: 0,
      unreadableCount: 0,
    });
    // The data folder names no device, and counts the zips a newer Upriv
    // wrote and those whose read failed.
    expect(listing.sections[1].device).toBeNull();
    expect(listing.sections[1].tooNewCount).toBe(2);
    expect(listing.sections[1].unreadableCount).toBe(1);
  });

  it("keeps the zips whose delete did not finish apart, a mode it does not know read as keys", () => {
    const row = {
      key: "data/rotating/20260527120000-notes.zip",
      fileName: "20260527120000-notes.zip",
      name: "",
      saved: false,
      sizeBytes: 7,
      mode: "all",
    };
    const { sections } = parseBackupListing({
      sections: [
        {
          folder: "data",
          kind: "default",
          status: "ok",
          entries: [],
          deleting: [row, { ...row, key: "data/rotating/x.zip", mode: "shred" }],
        },
      ],
    });
    expect(sections[0].entries).toEqual([]);
    expect(sections[0].deleting).toEqual([
      row,
      { ...row, key: "data/rotating/x.zip", mode: "keys" },
    ]);
    expect(() =>
      parseBackupListing({ sections: [{ folder: "data", deleting: [{ mode: "keys" }] }] }),
    ).toThrow(RpcError);
  });

  it("reads an unknown state as other and an unknown kind as another folder", () => {
    const { sections } = parseBackupListing({
      sections: [{ folder: "f2", kind: "sideways", status: "melted", entries: [] }],
    });
    expect(sections[0].status).toBe("other");
    expect(sections[0].kind).toBe("other");
  });

  it("refuses an answer without sections, or an entry without a key", () => {
    expect(() => parseBackupListing({})).toThrow(RpcError);
    expect(() => parseBackupListing(null)).toThrow(RpcError);
    expect(() => parseBackupEntry({ stamp: "1" })).toThrow(RpcError);
  });

  it("reads a name room that is not two counts as none", () => {
    const room = (nameRoom: unknown) => parseBackupEntry({ ...WIRE_ENTRY, nameRoom }).nameRoom;
    expect(room({ units: 0, bytes: 227 })).toEqual({ units: 0, bytes: 227 });
    expect(room(undefined)).toBeNull();
    expect(room({ units: -1, bytes: 227 })).toBeNull();
    expect(room({ units: 1.5, bytes: 227 })).toBeNull();
    expect(room({ units: 12 })).toBeNull();
  });
});

describe("parseBackupDestinations", () => {
  const ROW = {
    path: "/mnt/usb/upriv-backups/notes",
    choice: { kind: "row", number: 2, place: 2, name: "USB", path: "/mnt/USB" },
    folder: "/mnt/usb",
  };

  it("keeps each folder with the choice that names it", () => {
    const fixed = {
      path: "/home/ana/Upriv/upriv-backups/notes",
      choice: { kind: "fixed", choice: "default" },
    };
    expect(parseBackupDestinations([ROW, { ...fixed, folder: null }])).toEqual([
      ROW,
      { ...fixed, folder: null },
    ]);
    expect(parseBackupDestinations([])).toEqual([]);
  });

  it("refuses an answer that is no list, or a folder without a path or a choice", () => {
    for (const raw of [null, { path: ROW.path }, [ROW.path], [{ ...ROW, path: "" }]]) {
      expect(() => parseBackupDestinations(raw)).toThrow(RpcError);
    }
    expect(() => parseBackupDestinations([{ ...ROW, choice: { kind: "sideways" } }])).toThrow(
      RpcError,
    );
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
    const saved = parseBackupWritten({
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
    expect(saved.backup.key).toBe(WIRE_ENTRY.key);
    expect(saved.switched?.to).toEqual({ kind: "fixed", choice: "default" });
    expect(saved.switched?.skipped?.reason).toBe("missing");
    expect(saved.outsideBackups).toBe(false);
  });

  it("says when zips of the vault are recorded outside the data folder", () => {
    const saved = parseBackupWritten({ backup: WIRE_ENTRY, switched: null, outsideBackups: true });
    expect(saved.outsideBackups).toBe(true);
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
