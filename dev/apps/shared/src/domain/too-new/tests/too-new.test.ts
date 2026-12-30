import { describe, expect, it } from "vitest";
import { dataFolderTooNew, holdsTooNew, parseTooNewFiles, parseVaultTooNew } from "..";

describe("parseTooNewFiles", () => {
  it("reads every file core names, with its vault and numbers", () => {
    expect(
      parseTooNewFiles([
        { file: "app_settings", formatVersion: 2, readsUpTo: 1 },
        { file: "header", vaultId: "notes", formatVersion: 3, readsUpTo: 1 },
      ]),
    ).toEqual([
      { file: "app_settings", formatVersion: 2, readsUpTo: 1 },
      { file: "header", vaultId: "notes", formatVersion: 3, readsUpTo: 1 },
    ]);
  });

  it("leaves out a file it does not know and numbers that do not read", () => {
    expect(
      parseTooNewFiles([
        { file: "blob", formatVersion: 2, readsUpTo: 1 },
        { file: "state", formatVersion: "2", readsUpTo: 1 },
        { file: "state", formatVersion: 2, readsUpTo: 0 },
        { file: "groups", vaultId: "", formatVersion: 2, readsUpTo: 1 },
        null,
      ]),
    ).toEqual([{ file: "groups", formatVersion: 2, readsUpTo: 1 }]);
    expect(parseTooNewFiles(undefined)).toEqual([]);
  });
});

describe("parseVaultTooNew", () => {
  it("reads the files a vault row names, and nothing else", () => {
    expect(parseVaultTooNew("persistence")).toBe("persistence");
    expect(parseVaultTooNew("state")).toBe("state");
    expect(parseVaultTooNew("app_settings")).toBeUndefined();
    expect(parseVaultTooNew(undefined)).toBeUndefined();
  });
});

describe("the newer-file set on screen", () => {
  const list = { file: "data_folder_list", formatVersion: 2, readsUpTo: 1 } as const;
  const settings = { file: "app_settings", formatVersion: 2, readsUpTo: 1 } as const;

  it("finds a file by its kind", () => {
    expect(holdsTooNew([list, settings], "app_settings")).toBe(true);
    expect(holdsTooNew([list], "app_settings")).toBe(false);
  });

  it("shows the banner for a file of the data folder, not for the data folder list", () => {
    expect(dataFolderTooNew([list])).toBe(false);
    expect(dataFolderTooNew([list, settings])).toBe(true);
    expect(dataFolderTooNew([])).toBe(false);
  });
});
