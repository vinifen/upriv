import { describe, expect, it } from "vitest";
import { RpcError } from "../../core-rpc/errors";
import { formatBytes, formatMemoryBytes } from "../../format/bytes";
import { VAULT_DISPLAY_NAME_MAX_LENGTH } from "../../vault/constants";
import { VAULT_ERROR_CODES } from "../../vault/errors/codes";
import { archiveTestErrorMessage, createVaultErrorMessage } from "../errorMessages";

describe("archiveTestErrorMessage", () => {
  const appKey = "error.unexpected" as const;

  it("names the room an import needs and the room the drive has", () => {
    const short = new RpcError(VAULT_ERROR_CODES.IMPORT_SPACE_SHORT, "short", {
      needed: 5_000_000,
      available: 2_000,
    });
    expect(archiveTestErrorMessage(short, appKey)).toEqual({
      key: "toast.import_space_short",
      params: { needed: formatBytes(5_000_000), available: formatBytes(2_000) },
    });
  });

  it("names the memory a worker needs and the memory that is free", () => {
    const ram = new RpcError(VAULT_ERROR_CODES.INSUFFICIENT_RAM_IMPORT, "ram", {
      needed: 64_000_000,
      available: 1_000_000,
    });
    expect(archiveTestErrorMessage(ram, appKey)).toEqual({
      key: "error.insufficient_ram_import_free",
      params: { needed: formatMemoryBytes(64_000_000), available: formatMemoryBytes(1_000_000) },
    });
    const unread = new RpcError(VAULT_ERROR_CODES.INSUFFICIENT_RAM_IMPORT, "ram", {
      needed: 64_000_000,
      available: null,
    });
    expect(archiveTestErrorMessage(unread, appKey)).toEqual({
      key: "error.insufficient_ram_import_unread",
      params: { needed: formatMemoryBytes(64_000_000) },
    });
  });

  it("names the first file the drive cannot hold, and how many there are", () => {
    const oneItem = { path: "docs/film.mkv", reason: "too_large" };
    const one = new RpcError(VAULT_ERROR_CODES.IMPORT_BLOCKED, "blocked", {
      count: 1,
      items: [oneItem],
      whole: true,
    });
    expect(archiveTestErrorMessage(one, appKey)).toEqual({
      key: "vault.create.error.import_7z_too_large_one",
      params: { name: "docs/film.mkv" },
    });
    const many = new RpcError(VAULT_ERROR_CODES.IMPORT_BLOCKED, "blocked", {
      count: 3,
      items: [oneItem, { path: "docs/raw.iso", reason: "too_large" }],
      whole: true,
    });
    expect(archiveTestErrorMessage(many, appKey)).toEqual({
      key: "vault.create.error.import_7z_too_large",
      params: { name: "docs/film.mkv", count: "3" },
    });
  });

  it("reads a list with another reason, or with no line, as the app's map gives it", () => {
    const mixed = new RpcError(VAULT_ERROR_CODES.IMPORT_BLOCKED, "blocked", {
      count: 2,
      items: [
        { path: "a.txt", reason: "too_large" },
        { path: "b.txt", reason: "special" },
      ],
      whole: true,
    });
    expect(archiveTestErrorMessage(mixed, appKey)).toEqual({ key: appKey });
    const unnamed = new RpcError(VAULT_ERROR_CODES.IMPORT_BLOCKED, "blocked", {
      count: 2,
      items: [],
      whole: true,
    });
    expect(archiveTestErrorMessage(unnamed, appKey)).toEqual({ key: appKey });
  });

  it("says the file is refused when its data or its listing is", () => {
    const damaged = new RpcError(VAULT_ERROR_CODES.IMPORT_ARCHIVE_INVALID, "checksum");
    expect(archiveTestErrorMessage(damaged, appKey)).toEqual({
      key: "vault.create.error.import_7z_rejected",
    });
  });

  it("says the file could not be read when a read of it fails", () => {
    expect(archiveTestErrorMessage(new RpcError("io_error", "read"), appKey)).toEqual({
      key: "error.import_archive_not_found",
    });
  });

  it("reads any other error as the app's map gives it", () => {
    const gone = new RpcError(VAULT_ERROR_CODES.IMPORT_ARCHIVE_NOT_FOUND, "gone");
    expect(archiveTestErrorMessage(gone, "error.import_archive_not_found")).toEqual({
      key: "error.import_archive_not_found",
    });
    expect(archiveTestErrorMessage(new Error("bridge"), appKey)).toEqual({ key: appKey });
  });
});

describe("createVaultErrorMessage", () => {
  it("shows why the test could not tell, or its own line without a reason", () => {
    const reason = { key: "error.import_archive_not_found" } as const;
    expect(createVaultErrorMessage("archive_password_test_error", reason)).toBe(reason);
    expect(createVaultErrorMessage("archive_password_test_error")).toEqual({
      key: "vault.create.error.archive_password_test_error",
    });
  });

  it("gives a name too long its limit", () => {
    for (const code of ["too_long", "group_name_too_long"] as const) {
      expect(createVaultErrorMessage(code).params).toEqual({
        max: VAULT_DISPLAY_NAME_MAX_LENGTH,
      });
    }
  });

  it("shows every other code by its key alone, whatever the test said", () => {
    const reason = { key: "error.import_archive_not_found" } as const;
    expect(createVaultErrorMessage("archive_password_wrong", reason)).toEqual({
      key: "error.wrong_password",
    });
  });
});
