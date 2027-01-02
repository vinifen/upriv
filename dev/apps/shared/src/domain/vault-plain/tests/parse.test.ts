import { describe, expect, it } from "vitest";
import { formatIsoDate, type DateFormat } from "../../format/datetime";
import {
  parsePlainCloseSummary,
  parsePlainFolderStatus,
  parsePlainLeftover,
  parsePlainRecords,
  plainCloseToast,
  plainLeftoverHint,
  unreachablePlainRecord,
  unreachablePlainRecordI18nKey,
} from "..";

describe("a plain-text folder a newer Upriv marked", () => {
  const records = parsePlainRecords([
    { device: "a".repeat(32), system: "linux", path: "/old", token: "t1", state: "gone" },
    { device: "a".repeat(32), system: "linux", path: "/usb", token: "t2", state: "too_new" },
  ]);

  it("keeps the vault from opening, with its own line", () => {
    const record = unreachablePlainRecord(records);
    expect(record?.token).toBe("t2");
    expect(record && unreachablePlainRecordI18nKey(record)).toBe("plain.record.too_new");
  });
});

describe("parsePlainLeftover", () => {
  it("keeps the time the folder was made, and reads one its record does not say as empty", () => {
    const dated = parsePlainLeftover({ path: "/u/Notes", createdAt: "2026-01-01T00:00:00Z" });
    expect(dated?.createdAt).toBe("2026-01-01T00:00:00Z");
    expect(parsePlainLeftover({ path: "/u/Notes" })?.createdAt).toBe("");
    expect(parsePlainLeftover(null)).toBeNull();
  });
});

describe("plainLeftoverHint", () => {
  const EN: DateFormat = { locale: "en", timeFormat: "24h", dateOrder: "day" };
  it("names the time only when the record says it", () => {
    const leftover = parsePlainLeftover({ path: "/u/Notes", createdAt: "2026-01-01T00:00:00Z" });
    expect(plainLeftoverHint("Notes", leftover, EN)).toEqual({
      key: "recovery.hint_plain",
      params: { name: "Notes", since: formatIsoDate("2026-01-01T00:00:00Z", EN) },
    });
    expect(plainLeftoverHint("Notes", parsePlainLeftover({ path: "/u/Notes" }), EN)).toEqual({
      key: "recovery.hint_plain_undated",
      params: { name: "Notes" },
    });
    expect(plainLeftoverHint("Notes", null, EN).key).toBe("recovery.hint_plain_undated");
  });
});

describe("parsePlainCloseSummary", () => {
  it("keeps the counts close reports", () => {
    expect(
      parsePlainCloseSummary({
        saved: 1,
        conflicts: 0,
        held: 2,
        removed: 3,
        kept: 0,
        totals: { added: 1, changed: 0, removed: 0 },
        backupPinned: true,
      })?.backupPinned,
    ).toBe(true);
  });

  it("reports a leftover only when core says the folder holds one", () => {
    expect(parsePlainCloseSummary({ kept: 2, leftover: true })?.leftover).toBe(true);
    expect(parsePlainCloseSummary({ kept: 2 })?.leftover).toBe(false);
  });
});

describe("parsePlainFolderStatus", () => {
  it("tells the copies that are gone from the ones that lost content, and a lost folder", () => {
    const status = parsePlainFolderStatus({
      heldRemoved: { count: 60, paths: ["a.txt", 7] },
      heldShrunk: { count: 1, paths: ["b.txt"] },
      last: { folderMissing: true },
    });
    expect(status.removed).toEqual({ count: 60, paths: ["a.txt"] });
    expect(status.shrunk).toEqual({ count: 1, paths: ["b.txt"] });
    expect(status.missing).toBe(true);
  });

  it("asks nothing for a vault with no folder yet", () => {
    const none = { count: 0, paths: [] };
    const quiet = { removed: none, shrunk: none, missing: false };
    expect(parsePlainFolderStatus({ last: null })).toEqual(quiet);
    expect(parsePlainFolderStatus(null)).toEqual(quiet);
  });
});

describe("plainCloseToast", () => {
  const toast = (summary: Record<string, unknown>) =>
    plainCloseToast("Notes", parsePlainCloseSummary(summary));

  it("says first what still has plain text on the disk", () => {
    expect(toast({ kept: 2, held: 3 })).toEqual({
      key: "plain.close.kept",
      params: { name: "Notes", count: "2" },
    });
    expect(toast({ folderMissing: true, held: 3 })?.key).toBe("plain.close.missing");
    expect(toast({ held: 3 })?.key).toBe("plain.close.held");
    expect(toast({ held: 1 })?.key).toBe("plain.close.held_one");
  });

  it("says nothing after an ordinary close", () => {
    expect(toast({ saved: 4, removed: 9 })).toBeNull();
    expect(plainCloseToast("Notes", null)).toBeNull();
  });
});
