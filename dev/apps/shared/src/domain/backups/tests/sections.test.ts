import { describe, expect, it } from "vitest";
import {
  backupListSections,
  backupSectionSelection,
  backupsNotOnRecord,
  toggleBackupSection,
} from "../sections";
import type { VaultBackupEntry, VaultBackupSection } from "../types";

function entry(key: string, saved = false): VaultBackupEntry {
  return {
    key,
    stamp: "20260101000000",
    fileName: key.slice(key.lastIndexOf("/") + 1),
    name: "",
    vaultId: "notes",
    createdAt: "",
    sizeBytes: 1,
    saved,
    path: `/x/${key}`,
    weakerUnlock: false,
    strongerUnlock: false,
    differentPassword: false,
    onRecord: true,
    nameRoom: null,
  };
}

function section(
  folder: string,
  entries: VaultBackupEntry[],
  status: VaultBackupSection["status"] = "ok",
  deleting: VaultBackupSection["deleting"] = [],
  tooNewCount = 0,
  unreadableCount = 0,
): VaultBackupSection {
  return {
    folder,
    kind: folder === "data" ? "default" : "other",
    path: `/x/${folder}`,
    device: null,
    status,
    entries,
    tooNewCount,
    unreadableCount,
    deleting,
  };
}

describe("backupsNotOnRecord", () => {
  it("counts what this device's folders outside the data folder hold", () => {
    const others = (key: string) => ({ ...entry(key), onRecord: false });
    const desk = { device: { id: "desk", system: "linux" } } as const;
    const listing = {
      sections: [
        section("data", [others("data/rotating/a.zip")]),
        { ...section("f1", [entry("f1/rotating/a.zip"), others("f1/rotating/b.zip")]), ...desk },
        { ...section("f2", [entry("f2/rotating/a.zip")]), ...desk },
        {
          ...section("f3", [others("f3/rotating/a.zip")]),
          device: { id: "laptop", system: "windows" } as const,
        },
      ],
    };
    expect(backupsNotOnRecord(listing, "desk")).toEqual([{ folder: "/x/f1", count: 1 }]);
  });
});

describe("backupListSections", () => {
  it("lists Saves before the rotating backups in each folder, in core's order", () => {
    const sections = backupListSections({
      sections: [
        section("data", [entry("data/rotating/a.zip"), entry("data/saves/b.zip", true)]),
        section("f1", [entry("f1/rotating/c.zip")]),
      ],
    });
    expect(sections.map((one) => one.id)).toEqual(["data", "f1"]);
    expect(sections[0].groups.map((group) => group.saved)).toEqual([true, false]);
    expect(sections[0].keys).toEqual(["data/saves/b.zip", "data/rotating/a.zip"]);
  });

  it("shows an empty folder only while it cannot be reached", () => {
    const sections = backupListSections({
      sections: [section("data", []), section("f1", [], "missing")],
    });
    expect(sections.map((one) => one.id)).toEqual(["f1"]);
  });

  it("shows a folder that holds only zips whose delete did not finish", () => {
    const unfinished = {
      key: "f1/rotating/20260101000000-notes.zip",
      fileName: "20260101000000-notes.zip",
      name: "",
      saved: false,
      sizeBytes: 3,
      mode: "all" as const,
    };
    const sections = backupListSections({
      sections: [section("data", []), section("f1", [], "ok", [unfinished])],
    });
    expect(sections.map((one) => one.id)).toEqual(["f1"]);
    expect(sections[0].keys).toEqual([]);
    expect(sections[0].deleting).toEqual([unfinished]);
  });

  it("shows a folder whose zips are all a newer Upriv's, with their count", () => {
    const sections = backupListSections({
      sections: [section("data", []), section("f1", [], "ok", [], 2)],
    });
    expect(sections.map((one) => one.id)).toEqual(["f1"]);
    expect(sections[0].keys).toEqual([]);
    expect(sections[0].tooNewCount).toBe(2);
  });

  it("shows a folder that answers with zips whose read failed, with their count", () => {
    const sections = backupListSections({
      sections: [section("data", []), section("f1", [], "ok", [], 0, 1)],
    });
    expect(sections.map((one) => one.id)).toEqual(["f1"]);
    expect(sections[0].status).toBe("ok");
    expect(sections[0].unreadableCount).toBe(1);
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
