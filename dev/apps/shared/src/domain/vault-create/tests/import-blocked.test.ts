import { describe, expect, it } from "vitest";
import { RpcError } from "../../core-rpc/errors";
import { formatBytes } from "../../format/bytes";
import { VAULT_ERROR_CODES } from "../../vault/errors/codes";
import contract from "../import-list.json";
import {
  IMPORT_BLOCKED_LIST_MAX,
  importAnswer,
  importBlockedCopy,
  importBlockedList,
  importBlockedUnnamed,
  importLeftOutCount,
  importLeftOutList,
  importQuestion,
  importSourceReason,
  importSpaceShort,
  importSpaceShortMessage,
  importStoppedOutCount,
  leftOutReport,
  parseCreateEnding,
  parseImportBlocked,
  parseImportEnding,
  parseImportUnpacksLarge,
} from "../importBlocked";
import { filesTooLarge, type ImportRoomRequest } from "../importRoom";

describe("IMPORT_BLOCKED_LIST_MAX", () => {
  it("is core's line limit", () => {
    expect(IMPORT_BLOCKED_LIST_MAX).toBe(contract.lineLimit);
  });
});

const blockedError = (details: unknown) =>
  new RpcError(VAULT_ERROR_CODES.IMPORT_BLOCKED, "items cannot be imported", details);

describe("parseImportBlocked", () => {
  it("reads every named item and the count of all", () => {
    expect(
      parseImportBlocked(
        blockedError({
          count: 700,
          items: [
            { path: "Work/db", reason: "permission" },
            { path: "Work/agent.sock", reason: "special" },
          ],
        }),
      ),
    ).toEqual({
      count: 700,
      items: [
        { path: "Work/db", reason: "permission" },
        { path: "Work/agent.sock", reason: "special" },
      ],
      whole: false,
    });
  });

  it("reads a reason it does not know as unreadable, and drops an item with no path", () => {
    expect(
      parseImportBlocked(
        blockedError({
          count: 2,
          items: [{ path: "Work/a", reason: "quantum" }, { reason: "permission" }, "Work/b"],
        }),
      ),
    ).toEqual({ count: 2, items: [{ path: "Work/a", reason: "unreadable" }], whole: false });
  });

  it("counts at least the items it names when the count is missing", () => {
    expect(
      parseImportBlocked(blockedError({ items: [{ path: "Work/a", reason: "missing" }] })),
    ).toEqual({ count: 1, items: [{ path: "Work/a", reason: "missing" }], whole: false });
    expect(parseImportBlocked(blockedError(undefined))).toEqual({
      count: 0,
      items: [],
      whole: false,
    });
  });

  it("knows when the chosen item itself is what blocks", () => {
    expect(
      parseImportBlocked(
        blockedError({ count: 1, items: [{ path: "notes.txt", reason: "missing" }], whole: true }),
      )?.whole,
    ).toBe(true);
  });

  it("reads why a file inside an archive cannot come in", () => {
    const items = (["unsupported", "locked", "damaged"] as const).map((reason, index) => ({
      path: `Photos/${index}.jpg`,
      reason,
    }));
    expect(parseImportBlocked(blockedError({ count: 3, items }))?.items).toEqual(items);
  });

  it("answers null for any other error", () => {
    expect(parseImportBlocked(new RpcError("wrong_password", "no"))).toBeNull();
    expect(parseImportBlocked(new Error("import_blocked: no"))).toBeNull();
  });
});

describe("importQuestion", () => {
  const largeError = (details: unknown) =>
    new RpcError(VAULT_ERROR_CODES.IMPORT_UNPACKS_LARGE, "unpacks to a lot of data", details);
  const large = { packed: 12_000_000, bytes: 40_000_000_000, files: 3 };

  it("asks about the items that cannot come in, and about an archive that grows a lot", () => {
    expect(importQuestion(blockedError({ count: 1 }), "Trip", "Trip.zip")).toEqual({
      vaultName: "Trip",
      blocked: { count: 1, items: [], whole: false },
      stage: "refused",
    });
    expect(importQuestion(largeError(large), "Trip", "Trip.zip")).toEqual({
      vaultName: "Trip",
      fileName: "Trip.zip",
      large,
      stage: "large",
    });
  });

  it("asks nothing about an error the person cannot answer", () => {
    expect(importQuestion(new RpcError("wrong_password", "no"), "Trip", "Trip.zip")).toBeNull();
    expect(parseImportUnpacksLarge(blockedError({ count: 1 }))).toBeNull();
  });

  it("reads a size that is missing or odd as none", () => {
    expect(parseImportUnpacksLarge(largeError({ packed: "12", bytes: -1 }))).toEqual({
      packed: 0,
      bytes: 0,
      files: 0,
    });
  });

  it("answers each question with its own word, so a second run can carry both", () => {
    const refused = importQuestion(blockedError({ count: 1 }), "Trip", "Trip.zip");
    const grows = importQuestion(largeError(large), "Trip", "Trip.zip");
    expect(refused && importAnswer(refused)).toEqual({ leaveOut: true });
    expect(grows && importAnswer(grows)).toEqual({ allowLarge: true });
  });
});

describe("importBlockedList", () => {
  it("counts every item and names the first ones in path order", () => {
    const found = Array.from({ length: IMPORT_BLOCKED_LIST_MAX + 2 }, (_, index) => ({
      path: `Photos/${String(IMPORT_BLOCKED_LIST_MAX + 2 - index).padStart(4, "0")}`,
      reason: "unreadable" as const,
    }));
    const list = importBlockedList(found, found.length, false);
    expect(list.count).toBe(IMPORT_BLOCKED_LIST_MAX + 2);
    expect(list.items).toHaveLength(IMPORT_BLOCKED_LIST_MAX);
    expect(list.items[0].path).toBe("Photos/0001");
    const paths = list.items.map((item) => item.path);
    expect(paths).toEqual([...paths].sort());
    expect(list.whole).toBe(false);
  });

  it("counts at least the items given, and keeps the count beyond the names", () => {
    const items = [
      { path: "b", reason: "special" as const },
      { path: "a", reason: "permission" as const },
    ];
    expect(importBlockedList(items, 0, false)).toEqual({
      count: 2,
      items: [items[1], items[0]],
      whole: false,
    });
    expect(importBlockedList(items, 900, true).count).toBe(900);
  });
});

describe("importSourceReason", () => {
  it("reads why core could not read a file", () => {
    const unread = (details: unknown) =>
      new RpcError(VAULT_ERROR_CODES.IMPORT_SOURCE_UNREADABLE, "no", details);
    expect(importSourceReason(unread({ path: "/a", reason: "permission" }))).toBe("permission");
    expect(importSourceReason(unread({ reason: "link" }))).toBe("link");
    expect(importSourceReason(unread(undefined))).toBe("unreadable");
    expect(importSourceReason(unread({ reason: "quantum" }))).toBe("unreadable");
  });

  it("answers null for a failure of the vault", () => {
    expect(importSourceReason(new RpcError("io_error", "disk full"))).toBeNull();
    expect(importSourceReason(new Error("import_source_unreadable"))).toBeNull();
  });
});

describe("parseImportEnding", () => {
  it("reads a count, and anything else as none", () => {
    expect(parseImportEnding({ leftOut: 3 }).leftOut).toBe(3);
    expect(parseImportEnding({}).leftOut).toBe(0);
    expect(parseImportEnding({ leftOut: -2 }).leftOut).toBe(0);
    expect(parseImportEnding({ leftOut: "3" }).leftOut).toBe(0);
  });

  it("reads a stop only from stopped: true", () => {
    expect(parseImportEnding({ stopped: true }).stopped).toBe(true);
    expect(parseImportEnding({}).stopped).toBe(false);
    expect(parseImportEnding({ stopped: "true" }).stopped).toBe(false);
  });

  it("reads the files a stop kept out only for a stop, as a count", () => {
    expect(parseImportEnding({ stopped: true, notReached: 4 }).notReached).toBe(4);
    expect(parseImportEnding({ stopped: true, notReached: -1 }).notReached).toBe(0);
    expect(parseImportEnding({ stopped: true }).notReached).toBe(0);
    expect(parseImportEnding({ notReached: 4 }).notReached).toBe(0);
    const stopped = parseImportEnding({
      stopped: true,
      notReached: 4,
      unreadable: { count: 1, items: [{ path: "a.txt", reason: "missing" }] },
    });
    expect(importStoppedOutCount(stopped)).toBe(5);
  });

  it("reads a removed vault only from removed: true", () => {
    expect(parseImportEnding({ removed: true }).removed).toBe(true);
    expect(parseImportEnding({}).removed).toBe(false);
    expect(parseImportEnding({ removed: "true" }).removed).toBe(false);
  });

  it("reads the files the copy left out, with a folder line's count", () => {
    const ending = parseImportEnding({
      leftOut: 2,
      unreadable: {
        count: 5,
        items: [
          { path: "Album/2019", reason: "permission", files: 4 },
          { path: "Album/a.txt", reason: "too_large" },
          { path: "Album/b.txt", reason: "missing", files: "x" },
        ],
      },
    });
    expect(ending.unreadable).toEqual({
      count: 5,
      items: [
        { path: "Album/2019", reason: "permission", files: 4 },
        { path: "Album/a.txt", reason: "too_large" },
        { path: "Album/b.txt", reason: "missing" },
      ],
      whole: false,
    });
    expect(importLeftOutCount(ending)).toBe(7);
    expect(parseImportEnding({}).unreadable).toEqual({ count: 0, items: [], whole: false });
  });
});

describe("parseCreateEnding", () => {
  it("reads an import's ending, and what a copied vault came short of", () => {
    expect(
      parseCreateEnding({ renamed: 2, changed: 1, partsDamaged: 3, backupsLeftOut: 1 }),
    ).toEqual({
      ...parseImportEnding({ renamed: 2, changed: 1 }),
      partsDamaged: 3,
      backupsLeftOut: 1,
    });
    expect(parseCreateEnding({})).toEqual({
      ...parseImportEnding({}),
      partsDamaged: 0,
      backupsLeftOut: 0,
    });
  });
});

describe("leftOutReport", () => {
  const unreadable = {
    count: 2,
    items: [{ path: "Trip/day0", reason: "permission" as const, files: 2 }],
    whole: false,
  };
  const ended = { unreadable, notReached: 0, stopped: false, removed: false };

  it("opens the end window, with only Close, when the copy left files out", () => {
    expect(leftOutReport("Trip", ended)).toEqual({
      vaultName: "Trip",
      blocked: unreadable,
      stage: "left_out",
    });
    expect(
      leftOutReport("Trip", { ...ended, unreadable: { count: 0, items: [], whole: false } }),
    ).toBeNull();
  });

  it("opens it as a stopped import after a stop, with the files the stop kept out", () => {
    expect(leftOutReport("Trip", { ...ended, notReached: 5, stopped: true })).toEqual({
      vaultName: "Trip",
      blocked: unreadable,
      stage: "stopped",
      notReached: 5,
      removed: false,
    });
    expect(leftOutReport("Trip", { ...ended, stopped: true, removed: true })?.stage).toBe(
      "stopped",
    );
  });
});

describe("importBlockedCopy", () => {
  const blocked = (count: number, whole = false) => ({ count, items: [], whole });

  it("asks before anything is imported, and leaves only Close for a chosen item that is blocked", () => {
    const refused = importBlockedCopy({ vaultName: "Trip", blocked: blocked(3), stage: "refused" });
    expect(refused).toEqual({
      title: "modal.import_blocked.title",
      body: { key: "modal.import_blocked.body" },
      count: { key: "modal.import_blocked.count", params: { count: "3" } },
      notReached: null,
      proceed: "modal.import_blocked.leave_out",
    });
    const whole = importBlockedCopy({
      vaultName: "Trip",
      blocked: blocked(1, true),
      stage: "refused",
    });
    expect(whole.body).toEqual({ key: "modal.import_blocked.body_whole" });
    expect(whole.count).toEqual({ key: "modal.import_blocked.count_one" });
    expect(whole.proceed).toBeNull();
  });

  it("gives the sizes to judge an archive that grows a lot by, with no list", () => {
    const copy = (files: number) =>
      importBlockedCopy({
        vaultName: "Trip",
        fileName: "Trip.zip",
        large: { packed: 12_000_000, bytes: 40_000_000_000, files },
        stage: "large",
      });
    const params = {
      name: "Trip.zip",
      packed: formatBytes(12_000_000),
      unpacked: formatBytes(40_000_000_000),
    };
    expect(copy(3)).toEqual({
      title: "modal.import_blocked.title_large",
      body: { key: "modal.import_blocked.body_large", params: { ...params, count: "3" } },
      count: null,
      notReached: null,
      proceed: "modal.import_blocked.import_anyway",
    });
    expect(copy(1).body).toEqual({ key: "modal.import_blocked.body_large_one", params });
  });

  it("says the rest is in the vault when the copy left files out", () => {
    const left = importBlockedCopy({ vaultName: "Trip", blocked: blocked(1), stage: "left_out" });
    expect(left.title).toBe("modal.import_blocked.title_left_out");
    expect(left.body).toEqual({ key: "modal.import_blocked.body_left_out" });
    expect(left.proceed).toBeNull();
  });

  it("says a stopped import stopped, counts what it kept out, and says when the vault went", () => {
    const stopped = importBlockedCopy({
      vaultName: "Trip",
      blocked: blocked(2),
      stage: "stopped",
      notReached: 7,
      removed: false,
    });
    expect(stopped).toEqual({
      title: "modal.import_blocked.title_stopped",
      body: { key: "modal.import_blocked.body_stopped" },
      count: { key: "modal.import_blocked.count_stopped", params: { count: "2" } },
      notReached: { key: "modal.import_blocked.not_reached", params: { count: "7" } },
      proceed: null,
    });
    const removed = importBlockedCopy({
      vaultName: "Trip",
      blocked: blocked(1),
      stage: "stopped",
      notReached: 1,
      removed: true,
    });
    expect(removed.body).toEqual({ key: "modal.import_blocked.body_stopped_removed" });
    expect(removed.notReached).toEqual({ key: "modal.import_blocked.not_reached_one" });
    expect(
      importBlockedCopy({
        vaultName: "Trip",
        blocked: blocked(1),
        stage: "stopped",
        notReached: 0,
        removed: false,
      }).notReached,
    ).toBeNull();
  });
});

describe("importBlockedUnnamed", () => {
  it("counts the items the named lines do not cover", () => {
    expect(
      importBlockedUnnamed({
        count: 12,
        items: [
          { path: "Album/2019", reason: "permission", files: 8 },
          { path: "Album/a.txt", reason: "missing" },
        ],
        whole: false,
      }),
    ).toBe(3);
    expect(
      importBlockedUnnamed({ count: 1, items: [{ path: "a", reason: "link" }], whole: false }),
    ).toBe(0);
  });
});

describe("importLeftOutList", () => {
  const planned = ["Trip/p/x/1", "Trip/p/x/2", "Trip/p/y/1", "Trip/q/1", "Trip/q/2", "notes.txt"];

  it("makes the highest folder with nothing in one line, and names every other file", () => {
    const list = importLeftOutList(planned, [
      { path: "Trip/p/x/1", reason: "permission" },
      { path: "Trip/p/x/2", reason: "permission" },
      { path: "Trip/p/y/1", reason: "missing" },
      { path: "Trip/q/1", reason: "missing" },
    ]);
    expect(list).toEqual({
      count: 4,
      items: [
        { path: "Trip/p", reason: "permission", files: 3 },
        { path: "Trip/q/1", reason: "missing" },
      ],
      whole: false,
    });
  });

  it("makes a chosen folder with nothing in its own line", () => {
    const failed = planned
      .filter((path) => path.startsWith("Trip/"))
      .map((path) => ({ path, reason: "missing" as const }));
    expect(importLeftOutList(planned, failed).items).toEqual([
      { path: "Trip", reason: "missing", files: 5 },
    ]);
  });

  it("names a file the batch chose by itself", () => {
    expect(importLeftOutList(planned, [{ path: "notes.txt", reason: "permission" }]).items).toEqual(
      [{ path: "notes.txt", reason: "permission" }],
    );
  });
});

describe("importSpaceShort", () => {
  it("reads the sizes of a refusal for room, and nothing else", () => {
    const short = new RpcError(VAULT_ERROR_CODES.IMPORT_SPACE_SHORT, "short", {
      needed: 900,
      available: 100,
    });
    expect(importSpaceShort(short)).toEqual({ needed: 900, available: 100 });
    expect(
      importSpaceShort(new RpcError(VAULT_ERROR_CODES.IMPORT_SPACE_SHORT, "short")),
    ).toBeNull();
    expect(importSpaceShort(new RpcError("io_error", "disk full"))).toBeNull();
  });

  it("names both sizes in its message", () => {
    const short = new RpcError(VAULT_ERROR_CODES.IMPORT_SPACE_SHORT, "short", {
      needed: 9_000_000,
      available: 1_000,
    });
    expect(importSpaceShortMessage(short)).toEqual({
      key: "toast.import_space_short",
      params: { needed: formatBytes(9_000_000), available: formatBytes(1_000) },
    });
    expect(importSpaceShortMessage(new RpcError("io_error", "disk full"))).toBeNull();
  });
});

describe("filesTooLarge", () => {
  const files = [
    { name: "a", size: 10 },
    { name: "movie", size: 5_000 },
    { name: "b", size: 20 },
  ];

  it("answers the files above the drive's limit, and asks again for the rest", async () => {
    const asked: ImportRoomRequest[] = [];
    const tooLarge = await filesTooLarge(
      files,
      (file) => file.size,
      async (request) => {
        asked.push(request);
        return request.largest > 4_000 ? 4_000 : null;
      },
    );
    expect(tooLarge.map((file) => file.name)).toEqual(["movie"]);
    expect(asked).toEqual([
      { bytes: 5_030, files: 3, largest: 5_000 },
      { bytes: 30, files: 2, largest: 20 },
    ]);
  });

  it("asks once when every file fits, and passes a refusal on", async () => {
    let asks = 0;
    const room = async () => {
      asks += 1;
      return null;
    };
    expect(await filesTooLarge(files, (file) => file.size, room)).toEqual([]);
    expect(asks).toBe(1);

    const short = new RpcError(VAULT_ERROR_CODES.IMPORT_SPACE_SHORT, "short");
    await expect(
      filesTooLarge(
        files,
        (file) => file.size,
        async () => {
          throw short;
        },
      ),
    ).rejects.toBe(short);
  });
});
