import { describe, expect, it } from "vitest";
import {
  SAF_DATA_FOLDER,
  dataFolderPathOf,
  dataFolderLogsDisplayPath,
  dataFolderUprivOpenPath,
  vaultStoreDisplayPaths,
} from "../paths";

describe("dataFolderPathOf", () => {
  it("uses found rootPath (data folder, not .upriv)", () => {
    expect(
      dataFolderPathOf(
        { status: "found", rootPath: "/data", source: "default", fileNotices: [], tooNew: [] },
        "/mock",
      ),
    ).toBe("/data");
  });

  it("falls back when resolve is not found", () => {
    expect(
      dataFolderPathOf(
        {
          status: "needs_setup",
          defaultDataFolderAnchor: "/home",
          distribution: "dev",
          ended: [],
          fileNotices: [],
          tooNew: [],
        },
        "/mock",
      ),
    ).toBe("/mock");
  });
});

describe("vaultStoreDisplayPaths", () => {
  it("joins POSIX data folder as {root}/.upriv/vaults/<id>/…", () => {
    expect(vaultStoreDisplayPaths("/data", "notes")).toEqual({
      storePath: "/data/.upriv/vaults/notes/store/",
      backupsPath: "/data/.upriv/vaults/notes/backups/",
    });
  });

  it("does not POSIX-join SAF content URIs", () => {
    const uri = "content://com.android.externalstorage.documents/tree/primary%3AUpriv";
    expect(vaultStoreDisplayPaths(uri, "notes")).toEqual({
      storePath: `${uri} · .upriv/vaults/notes/store`,
      backupsPath: `${uri} · .upriv/vaults/notes/backups`,
    });
  });
});

describe("dataFolderUprivOpenPath", () => {
  it("opens a POSIX data folder at the path itself", () => {
    expect(dataFolderUprivOpenPath("/data/", "vaults/notes/store")).toBe(
      "/data/.upriv/vaults/notes/store",
    );
  });

  it("opens a storage-access tree through the logical data folder path", () => {
    const uri = "content://com.android.externalstorage.documents/tree/primary%3ADocuments";
    expect(dataFolderUprivOpenPath(uri, "logs")).toBe(`${SAF_DATA_FOLDER}/.upriv/logs`);
  });

  it("has nothing to open before a data folder exists", () => {
    expect(dataFolderUprivOpenPath("  ", "logs")).toBe("");
  });
});

describe("dataFolderLogsDisplayPath", () => {
  it("places logs under .upriv/, not beside the data folder", () => {
    expect(dataFolderLogsDisplayPath("/data")).toBe("/data/.upriv/logs");
    expect(dataFolderLogsDisplayPath("/data/")).toBe("/data/.upriv/logs");
  });

  it("labels SAF trees without joining path segments", () => {
    const uri = "content://com.android.externalstorage.documents/tree/primary%3AUpriv";
    expect(dataFolderLogsDisplayPath(uri)).toBe(`${uri} · .upriv/logs`);
  });
});
