import { describe, expect, it } from "vitest";
import { fileNoticesMessage, parseFileNotices } from "..";
import { fileNoticeToast } from "../messages";

describe("parseFileNotices", () => {
  it("reads each notice and leaves out one it does not know", () => {
    expect(
      parseFileNotices([
        { kind: "quarantined", file: "settings", renamedTo: "settings.toml.corrupt.x" },
        { kind: "missing", file: "config", vaultId: "notes", vaultName: "Notes" },
        { kind: "record_unreadable", file: "state" },
        { kind: "disk_error", file: "blob", vaultId: "notes" },
        { kind: "changes_lost", file: "blob", vaultId: "notes", vaultName: "Notes" },
        { kind: "rewritten", file: "settings" },
        { kind: "missing", file: "header" },
        "notes",
      ]),
    ).toEqual([
      { kind: "quarantined", file: "settings", renamedTo: "settings.toml.corrupt.x" },
      { kind: "missing", file: "config", vaultId: "notes", vaultName: "Notes" },
      { kind: "record_unreadable", file: "state" },
      { kind: "disk_error", file: "blob", vaultId: "notes" },
      { kind: "changes_lost", file: "blob", vaultId: "notes", vaultName: "Notes" },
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
        file: "config",
        vaultId: "notes",
        renamedTo: "config.toml.corrupt.x",
      })?.params,
    ).toEqual({ name: "config.toml.corrupt.x", vault: "notes" });
    expect(
      fileNoticeToast({ kind: "quarantined", file: "groups", renamedTo: "g.corrupt" }),
    ).toEqual({ key: "toast.file_quarantined.groups", params: { name: "g.corrupt" } });
  });

  it("says a missing settings file was written again, and nothing for one core does not send", () => {
    expect(fileNoticeToast({ kind: "missing", file: "settings" })?.key).toBe(
      "toast.file_missing.settings",
    );
    expect(fileNoticeToast({ kind: "missing", file: "config", vaultId: "notes" })).toEqual({
      key: "toast.file_missing.config",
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
    expect(fileNoticeToast({ kind: "changes_lost", file: "config" })).toBeNull();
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
          { kind: "missing", file: "settings" },
          { kind: "missing", file: "state" },
          { kind: "quarantined", file: "groups", renamedTo: "g.corrupt" },
        ],
        t,
      ),
    ).toBe("toast.file_missing.settings toast.file_quarantined.groups(g.corrupt)");
    expect(fileNoticesMessage([], t)).toBeNull();
    expect(fileNoticesMessage([{ kind: "missing", file: "state" }], t)).toBeNull();
  });
});
