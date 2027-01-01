import { describe, expect, it } from "vitest";
import { RpcError } from "../../core-rpc/errors";
import {
  parseDataFolderApplied,
  parseDataFolderDeleteOutcome,
  parseDataFolderDeleteProbe,
  parseDataFolderList,
  parseDataFolderReturned,
  parseDataFolderSearch,
  parseQuarantinedFiles,
  parseDataFolderResolve,
} from "../parse";

describe("parseDataFolderResolve", () => {
  it("reads a data folder found by each source, with its choice of the list", () => {
    const choices = {
      explicit: null,
      default: { kind: "fixed", choice: "default" },
      row: { kind: "row", number: 1, place: 1, name: "USB", path: "/mnt/USB" },
    } as const;
    for (const source of ["explicit", "default", "row"] as const) {
      const choice = choices[source];
      const answer = { status: "found", rootPath: "/data", source, choice };
      expect(parseDataFolderResolve(answer)).toEqual({
        ...answer,
        switch: null,
        awaiting: false,
        fileNotices: [],
        tooNew: [],
      });
    }
  });

  it("carries the switch to another data folder, with the one used last time", () => {
    const usb = { kind: "row", number: 1, place: 1, name: "USB", path: "/mnt/USB" };
    const answer = parseDataFolderResolve({
      status: "found",
      rootPath: "/app/Upriv",
      source: "default",
      switch: {
        list: "data_folder",
        to: { kind: "fixed", choice: "default" },
        skipped: { choice: usb, reason: "not_responding" },
        last: usb,
      },
      awaiting: true,
    });
    expect(answer).toMatchObject({
      awaiting: true,
      switch: { skipped: { choice: usb, reason: "not_responding" }, last: usb },
    });
  });

  it("carries the files a newer Upriv wrote", () => {
    expect(
      parseDataFolderResolve({
        status: "needs_setup",
        distribution: "portable",
        tooNew: [{ file: "data_folder_list", formatVersion: 2, readsUpTo: 1 }],
      }).tooNew,
    ).toEqual([{ file: "data_folder_list", formatVersion: 2, readsUpTo: 1 }]);
  });

  it("carries what core did to a file it could not read", () => {
    expect(
      parseDataFolderResolve({
        status: "found",
        rootPath: "/data",
        source: "default",
        fileNotices: [
          { kind: "quarantined", file: "groups", renamedTo: "vault_groups.toml.corrupt.1" },
        ],
      }).fileNotices,
    ).toEqual([{ kind: "quarantined", file: "groups", renamedTo: "vault_groups.toml.corrupt.1" }]);
  });

  it("reads the first run", () => {
    expect(
      parseDataFolderResolve({
        status: "needs_setup",
        distribution: "portable",
      }),
    ).toEqual({
      status: "needs_setup",
      distribution: "portable",
      ended: [],
      fileNotices: [],
      tooNew: [],
    });
  });

  it("reads the choice to open that did not answer, a row or Default", () => {
    expect(
      parseDataFolderResolve({
        status: "choice_failed",
        choice: { kind: "row", number: 2, place: 2, name: "USB", path: "/mnt/USB" },
        reason: "missing",
        ended: ["Notes", 7],
      }),
    ).toEqual({
      status: "choice_failed",
      choice: { kind: "row", number: 2, place: 2, name: "USB", path: "/mnt/USB" },
      reason: "missing",
      ended: ["Notes"],
      fileNotices: [],
      tooNew: [],
    });
    expect(
      parseDataFolderResolve({
        status: "choice_failed",
        choice: { kind: "fixed", choice: "default" },
        reason: "deleting",
      }),
    ).toMatchObject({ choice: { kind: "fixed", choice: "default" }, reason: "deleting" });
  });

  it("refuses anything else", () => {
    expect(() => parseDataFolderResolve(null)).toThrow(RpcError);
    expect(() => parseDataFolderResolve({ status: "found", rootPath: "/x" })).toThrow(RpcError);
    expect(() =>
      parseDataFolderResolve({ status: "needs_setup", distribution: "nowhere" }),
    ).toThrow(RpcError);
    expect(() => parseDataFolderResolve({ status: "choice_failed", reason: "missing" })).toThrow(
      RpcError,
    );
    expect(() => parseDataFolderResolve({ status: "lost" })).toThrow(RpcError);
  });
});

describe("data folder list results", () => {
  const id = "a".repeat(32);

  it("reads the list with Default's folder and per-device rows", () => {
    const view = parseDataFolderList({
      list: {
        devices: {
          [id]: {
            system: "linux",
            order: [1, "default"],
            next_number: 2,
            rows: [{ number: 1, name: "", path: "/media/usb" }],
          },
        },
      },
      inUse: { kind: "row", number: 1, place: 1, name: "", path: "/mnt/1" },
      defaultFolder: "/app",
      explicit: null,
    });
    expect(view.defaultFolder).toBe("/app");
    expect(view.explicit).toBeNull();
    expect(view.inUse).toBe(1);
    expect(view.groups[id].order).toEqual([1, "default"]);
    const empty = parseDataFolderList({ list: {}, defaultFolder: null, explicit: null });
    expect(empty.groups).toEqual({});
    expect(empty.inUse).toBeNull();
  });

  it("reads an apply and a search, with the vaults they ended", () => {
    expect(
      parseDataFolderApplied({
        rootPath: "/media/usb",
        source: "row",
        switched: true,
        ended: ["Notes"],
        unchangedNames: [{ path: "/media/usb", reason: "no_permission" }, { path: 7 }],
      }),
    ).toEqual({
      rootPath: "/media/usb",
      source: "row",
      switched: true,
      firstAway: null,
      ended: ["Notes"],
      unchangedNames: [{ path: "/media/usb", reason: "no_permission" }],
    });
    const usb = { kind: "row", number: 1, place: 1, name: "USB", path: "/mnt/USB" };
    expect(
      parseDataFolderApplied({
        rootPath: "/app/Upriv",
        source: "default",
        switched: false,
        firstAway: { choice: usb, reason: "missing" },
      }).firstAway,
    ).toEqual({ choice: usb, reason: "missing" });
    expect(parseDataFolderSearch({ found: null, switch: null, ended: [] })).toEqual({
      found: null,
      switch: null,
      ended: [],
    });
    expect(parseDataFolderSearch({ found: usb }).found).toEqual(usb);
  });

  it("reads the data folder that is back, and whether another is still awaited", () => {
    const usb = { kind: "row", number: 1, place: 1, name: "USB", path: "/mnt/USB" };
    expect(parseDataFolderReturned({ choice: usb, waiting: true })).toEqual({
      choice: usb,
      waiting: true,
    });
    expect(parseDataFolderReturned({ choice: null })).toEqual({ choice: null, waiting: false });
  });
});

describe("parseQuarantinedFiles", () => {
  it("reads the names of the files renamed aside", () => {
    expect(parseQuarantinedFiles({ names: ["state.json.corrupt.20261211120000"] })).toEqual([
      "state.json.corrupt.20261211120000",
    ]);
    expect(parseQuarantinedFiles({ names: [] })).toEqual([]);
  });

  it("refuses an answer that holds no list of names", () => {
    expect(() => parseQuarantinedFiles({})).toThrow(RpcError);
    expect(() => parseQuarantinedFiles({ names: [1] })).toThrow(RpcError);
  });
});

describe("parseDataFolderDeleteProbe and outcome", () => {
  it("refuses a preview without a target identity", () => {
    expect(() => parseDataFolderDeleteProbe({ name: "Upriv", vaults: 1 })).toThrow();
  });

  it("parses probe fields including recorded mark, plain-text warnings, and devices", () => {
    const devId = "b".repeat(32);
    const probe = parseDataFolderDeleteProbe({
      name: "Upriv",
      vaults: 2,
      inUse: true,
      recorded: "keys",
      confirmation: "target-id",
      rowPath: null,
      recordedOutsideBackups: true,
      hasOutsideBackups: true,
      tooNew: true,
      plainKept: [
        {
          vault: "Notes",
          reason: "elsewhere",
          device: devId,
          system: "windows",
          path: "D:\\Unlocked",
        },
        { vault: "Work", reason: "unreadable" },
      ],
      devices: { [devId]: { system: "windows", number: 1, name: "Desk" } },
    });
    expect(probe).toEqual({
      name: "Upriv",
      vaults: 2,
      inUse: true,
      recorded: "keys",
      confirmation: "target-id",
      rowPath: null,
      recordedOutsideBackups: true,
      hasOutsideBackups: true,
      tooNew: true,
      plainKept: [
        {
          vault: "Notes",
          reason: "elsewhere",
          device: devId,
          system: "windows",
          path: "D:\\Unlocked",
        },
        { vault: "Work", reason: "unreadable" },
      ],
      devices: { [devId]: { system: "windows", number: 1, name: "Desk" } },
    });
  });

  it("parses delete outcome", () => {
    expect(parseDataFolderDeleteOutcome({ inUse: false, outsideKept: true, plainKept: 2 })).toEqual(
      {
        inUse: false,
        outsideKept: true,
        plainKept: 2,
      },
    );
    expect(parseDataFolderDeleteOutcome({ inUse: false })).toEqual({
      inUse: false,
      outsideKept: false,
      plainKept: 0,
    });
    expect(() => parseDataFolderDeleteOutcome(null)).toThrow(RpcError);
  });
});
