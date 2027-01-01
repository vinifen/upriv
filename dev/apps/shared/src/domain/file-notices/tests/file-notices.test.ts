import { describe, expect, it } from "vitest";
import { fileNoticesMessage, parseFileNotices } from "..";
import { fileNoticeToast } from "../messages";

describe("parseFileNotices", () => {
  it("reads each notice and leaves out one it does not know", () => {
    expect(
      parseFileNotices([
        { kind: "quarantined", file: "app_settings", renamedTo: "app_settings.toml.corrupt.x" },
        { kind: "missing", file: "vault_settings", vaultId: "notes", vaultName: "Notes" },
        { kind: "record_unreadable", file: "state" },
        { kind: "disk_error", file: "blob", vaultId: "notes" },
        { kind: "changes_lost", file: "blob", vaultId: "notes", vaultName: "Notes" },
        {
          kind: "backups_stayed",
          file: "backup",
          vaultId: "trip",
          folder: "/usb/upriv-backups/notes",
          count: 2,
        },
        { kind: "rewritten", file: "app_settings" },
        { kind: "missing", file: "header" },
        "notes",
      ]),
    ).toEqual([
      { kind: "quarantined", file: "app_settings", renamedTo: "app_settings.toml.corrupt.x" },
      { kind: "missing", file: "vault_settings", vaultId: "notes", vaultName: "Notes" },
      { kind: "record_unreadable", file: "state" },
      { kind: "disk_error", file: "blob", vaultId: "notes" },
      { kind: "changes_lost", file: "blob", vaultId: "notes", vaultName: "Notes" },
      {
        kind: "backups_stayed",
        file: "backup",
        vaultId: "trip",
        folder: "/usb/upriv-backups/notes",
        count: 2,
      },
    ]);
  });

  it("reads an answer without notices as none", () => {
    expect(parseFileNotices(undefined)).toEqual([]);
    expect(parseFileNotices({})).toEqual([]);
  });
});

describe("fileNoticeToast", () => {
  it("names the new name, and the vault by its name or else its ID", () => {
    expect(
      fileNoticeToast({
        kind: "quarantined",
        file: "persistence",
        vaultId: "notes",
        vaultName: "My notes",
        renamedTo: "persistence.json.corrupt.x",
      }),
    ).toEqual({
      key: "toast.file_quarantined.persistence",
      params: { name: "persistence.json.corrupt.x", vault: "My notes" },
    });
    expect(
      fileNoticeToast({
        kind: "quarantined",
        file: "vault_settings",
        vaultId: "notes",
        renamedTo: "vault_settings.toml.corrupt.x",
      })?.params,
    ).toEqual({ name: "vault_settings.toml.corrupt.x", vault: "notes" });
    expect(
      fileNoticeToast({ kind: "quarantined", file: "groups", renamedTo: "g.corrupt" }),
    ).toEqual({ key: "toast.file_quarantined.groups", params: { name: "g.corrupt" } });
  });

  it("says a missing settings file was written again, and nothing for one core does not send", () => {
    expect(fileNoticeToast({ kind: "missing", file: "app_settings" })?.key).toBe(
      "toast.file_missing.app_settings",
    );
    expect(fileNoticeToast({ kind: "missing", file: "vault_settings", vaultId: "notes" })).toEqual({
      key: "toast.file_missing.vault_settings",
      params: { vault: "notes" },
    });
    expect(fileNoticeToast({ kind: "missing", file: "state" })).toBeNull();
  });

  it("names the vault whose encrypted files the disk could not read", () => {
    expect(
      fileNoticeToast({ kind: "disk_error", file: "blob", vaultId: "notes", vaultName: "Notes" }),
    ).toEqual({ key: "toast.vault_disk_error", params: { vault: "Notes" } });
    expect(fileNoticeToast({ kind: "quarantined", file: "blob" })).toBeNull();
  });

  it("names the open vault whose newest changes were gone from the disk", () => {
    expect(
      fileNoticeToast({ kind: "changes_lost", file: "blob", vaultId: "notes", vaultName: "Notes" }),
    ).toEqual({ key: "toast.vault_changes_lost", params: { vault: "Notes" } });
    expect(fileNoticeToast({ kind: "changes_lost", file: "vault_settings" })).toBeNull();
  });

  it("says how many backups stayed in the folder of the old name, as the screen names it", () => {
    const stayed = { kind: "backups_stayed", file: "backup", folder: "/tree/notes" } as const;
    expect(fileNoticeToast({ ...stayed, count: 2 })).toEqual({
      key: "toast.backups_stayed",
      params: { count: 2, folder: "/tree/notes" },
    });
    expect(fileNoticeToast({ ...stayed, count: 1 }, () => "Backups/notes")).toEqual({
      key: "toast.backups_stayed_one",
      params: { folder: "Backups/notes" },
    });
  });

  it("says a record of unfinished work is left as it is", () => {
    expect(fileNoticeToast({ kind: "record_unreadable", file: "state" })?.key).toBe(
      "toast.state_record_unreadable",
    );
  });
});

describe("fileNoticesMessage", () => {
  const t = (key: string, params?: Record<string, string | number>) =>
    params && Object.keys(params).length > 0 ? `${key}(${Object.values(params).join(",")})` : key;

  it("says every notice in one toast, in order, and nothing for none", () => {
    expect(
      fileNoticesMessage(
        [
          { kind: "missing", file: "app_settings" },
          { kind: "missing", file: "state" },
          { kind: "quarantined", file: "groups", renamedTo: "g.corrupt" },
        ],
        t,
      ),
    ).toBe("toast.file_missing.app_settings toast.file_quarantined.groups(g.corrupt)");
    expect(fileNoticesMessage([], t)).toBeNull();
    expect(fileNoticesMessage([{ kind: "missing", file: "state" }], t)).toBeNull();
  });
});
