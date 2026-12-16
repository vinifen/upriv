import { describe, expect, it } from "vitest";
import { RpcError } from "../../core-rpc/errors";
import {
  parseDataFolderApplied,
  parseDataFolderDeleteOutcome,
  parseDataFolderDeleteProbe,
  parseDataFolderList,
  parseDataFolderSearch,
  parseQuarantinedFiles,
  parseDataFolderResolve,
} from "../parse";

describe("parseDataFolderResolve", () => {
  it("reads a data folder found by each source", () => {
    for (const source of ["explicit", "default", "row"] as const) {
      expect(parseDataFolderResolve({ status: "found", rootPath: "/data", source })).toEqual({
        status: "found",
        rootPath: "/data",
        source,
        fileNotices: [],
        tooNew: [],
      });
    }
  });

  it("carries the files a newer Upriv wrote", () => {
    expect(
      parseDataFolderResolve({
        status: "needs_setup",
        defaultDataFolderAnchor: "/app",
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

  it("keeps a relocate notice", () => {
    expect(
      parseDataFolderResolve({
        status: "found",
        rootPath: "/data",
        source: "default",
        relocateNotice: "left_behind",
        relocatePath: "C:/Program",
      }),
    ).toMatchObject({ relocateNotice: "left_behind", relocatePath: "C:/Program" });
  });

  it("reads the first run", () => {
    expect(
      parseDataFolderResolve({
        status: "needs_setup",
        defaultDataFolderAnchor: "/app",
        distribution: "portable",
      }),
    ).toEqual({
      status: "needs_setup",
      defaultDataFolderAnchor: "/app",
      distribution: "portable",
      ended: [],
      fileNotices: [],
      tooNew: [],
    });
  });

  it("reads the selected choice that did not answer, a row or Default", () => {
    expect(
      parseDataFolderResolve({
        status: "selected_failed",
        choice: { kind: "row", number: 2, name: "USB" },
        reason: "missing",
        ended: ["Notes", 7],
      }),
    ).toEqual({
      status: "selected_failed",
      choice: { kind: "row", number: 2, name: "USB" },
      reason: "missing",
      ended: ["Notes"],
      fileNotices: [],
      tooNew: [],
    });
    expect(
      parseDataFolderResolve({
        status: "selected_failed",
        choice: { kind: "fixed", choice: "default" },
        reason: "deleting",
      }),
    ).toMatchObject({ choice: { kind: "fixed", choice: "default" }, reason: "deleting" });
  });

  it("refuses anything else", () => {
    expect(() => parseDataFolderResolve(null)).toThrow(RpcError);
    expect(() => parseDataFolderResolve({ status: "found", rootPath: "/x" })).toThrow(RpcError);
    expect(() =>
      parseDataFolderResolve({ status: "needs_setup", defaultDataFolderAnchor: "/a" }),
    ).toThrow(RpcError);
    expect(() => parseDataFolderResolve({ status: "selected_failed", reason: "missing" })).toThrow(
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
            selected: 1,
            next_number: 2,
            rows: [{ number: 1, name: "", path: "/media/usb" }],
          },
        },
      },
      defaultFolder: "/app",
      explicit: null,
    });
    expect(view.defaultFolder).toBe("/app");
    expect(view.explicit).toBeNull();
    expect(view.groups[id].selected).toBe(1);
    const empty = parseDataFolderList({ list: {}, defaultFolder: null, explicit: null });
    expect(empty.groups).toEqual({});
  });

  it("reads an apply and a search, with the vaults they ended", () => {
    expect(
      parseDataFolderApplied({
        rootPath: "/media/usb",
        source: "row",
        switched: true,
        privateRoot: "moved",
        ended: ["Notes"],
      }),
    ).toEqual({
      rootPath: "/media/usb",
      source: "row",
      switched: true,
      privateRoot: "moved",
      ended: ["Notes"],
    });
    expect(parseDataFolderSearch({ found: false, switch: null, ended: [] })).toEqual({
      found: false,
      switch: null,
      ended: [],
    });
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
