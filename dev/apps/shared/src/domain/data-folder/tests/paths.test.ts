import { describe, expect, it } from "vitest";
import {
  SAF_DATA_FOLDER,
  dataFolderPathOf,
  dataFolderOpenPath,
  dataFolderShownPath,
} from "../paths";
import { joinFolder } from "../../folder-lists";

describe("dataFolderPathOf", () => {
  it("uses found rootPath (data folder, not .upriv)", () => {
    expect(
      dataFolderPathOf(
        {
          status: "found",
          rootPath: "/data",
          source: "default",
          choice: { kind: "fixed", choice: "default" },
          switch: null,
          awaiting: false,
          fileNotices: [],
          tooNew: [],
        },
        "/mock",
      ),
    ).toBe("/data");
  });

  it("falls back when resolve is not found", () => {
    expect(
      dataFolderPathOf(
        {
          status: "needs_setup",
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

const DOCUMENTS = "content://com.android.externalstorage.documents/tree/primary%3ADocuments";

describe("dataFolderOpenPath", () => {
  it("opens a folder inside a computer's data folder at the path itself", () => {
    expect(dataFolderOpenPath("/data/", ".upriv/logs")).toBe("/data/.upriv/logs");
    expect(dataFolderOpenPath("/data/", "upriv-backups/notes")).toBe("/data/upriv-backups/notes");
  });

  it("opens a storage-access folder through the logical data folder path", () => {
    expect(dataFolderOpenPath(DOCUMENTS, ".upriv/logs")).toBe(`${SAF_DATA_FOLDER}/.upriv/logs`);
  });

  it("has nothing to open before a data folder exists", () => {
    expect(dataFolderOpenPath("  ", "logs")).toBe("");
  });
});

describe("dataFolderShownPath", () => {
  it("names a folder inside a computer's data folder by its path", () => {
    expect(dataFolderShownPath("/data/", ".upriv/logs")).toBe("/data/.upriv/logs");
    expect(dataFolderShownPath(" ", ".upriv/logs")).toBe("");
  });

  it("names a folder inside a storage-access folder by where it is", () => {
    const upriv = joinFolder("android", DOCUMENTS, "Upriv");
    expect(dataFolderShownPath(upriv, ".upriv/vaults/notes/store")).toBe(
      "Documents/Upriv/.upriv/vaults/notes/store",
    );
  });
});
