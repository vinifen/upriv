import { describe, expect, it } from "vitest";
import { RpcError } from "../../core-rpc/errors";
import {
  DATA_FOLDER_ERROR_CODES,
  dataFolderDeleteIncompleteLeft,
  dataFolderDeleteRefusedDetails,
  isDataFolderGoneError,
  shouldBumpDataFolderEpoch,
  dataFolderGoneRpcError,
} from "../errors";
import { formatDataFolderDeletedToast, formatDataFolderDeleteError } from "../messages";

describe("shouldBumpDataFolderEpoch", () => {
  it("bumps the Gate for a data folder that is gone or does not answer", () => {
    for (const code of [
      DATA_FOLDER_ERROR_CODES.NOT_FOUND,
      DATA_FOLDER_ERROR_CODES.UNREACHABLE,
      "saf_unauthorized",
      "saf_invalid_tree",
    ]) {
      expect(shouldBumpDataFolderEpoch(new RpcError(code, code)), code).toBe(true);
    }
  });

  it("does not bump for vault-layer, transport, busy, or newer-file errors", () => {
    for (const code of [
      "vault_not_found",
      "wrong_password",
      "file_too_new",
      DATA_FOLDER_ERROR_CODES.IO_ERROR,
      DATA_FOLDER_ERROR_CODES.DISK_READ_ONLY,
      DATA_FOLDER_ERROR_CODES.FILE_IN_USE,
      DATA_FOLDER_ERROR_CODES.BUSY,
      DATA_FOLDER_ERROR_CODES.UNAVAILABLE,
      DATA_FOLDER_ERROR_CODES.UNRECOGNIZED,
    ]) {
      expect(shouldBumpDataFolderEpoch(new RpcError(code, code)), code).toBe(false);
    }
    expect(shouldBumpDataFolderEpoch(new Error("boom"))).toBe(false);
  });
});

describe("isDataFolderGoneError", () => {
  it("is true when the data folder in use is gone or its grant is lost", () => {
    expect(isDataFolderGoneError(dataFolderGoneRpcError())).toBe(true);
    expect(isDataFolderGoneError(new RpcError("saf_unauthorized", "grant"))).toBe(true);
  });

  it("is false for a .upriv that is not a folder, an unreachable one, and other errors", () => {
    expect(isDataFolderGoneError(new RpcError(DATA_FOLDER_ERROR_CODES.UNRECOGNIZED, "x"))).toBe(
      false,
    );
    expect(isDataFolderGoneError(new RpcError(DATA_FOLDER_ERROR_CODES.UNREACHABLE, "x"))).toBe(
      false,
    );
    expect(isDataFolderGoneError(new Error("x"))).toBe(false);
  });
});

describe("data folder delete errors and toasts", () => {
  const t = (key: string, vars?: Record<string, string | number>) =>
    vars ? `${key}:${JSON.stringify(vars)}` : key;

  it("extracts details from data_folder_delete_refused and data_folder_delete_incomplete", () => {
    expect(
      dataFolderDeleteRefusedDetails(
        new RpcError(DATA_FOLDER_ERROR_CODES.DELETE_REFUSED, "refused", {
          vault: "Notes",
          reason: "vault_open_elsewhere",
        }),
      ),
    ).toEqual({ vault: "Notes", reason: "vault_open_elsewhere" });
    expect(
      dataFolderDeleteIncompleteLeft(
        new RpcError(DATA_FOLDER_ERROR_CODES.DELETE_INCOMPLETE, "left", { left: 3 }),
      ),
    ).toBe(3);
  });

  it("formats refused and incomplete errors with localized vault reason and counts", () => {
    expect(
      formatDataFolderDeleteError(
        new RpcError(DATA_FOLDER_ERROR_CODES.DELETE_REFUSED, "refused", {
          vault: "Notes",
          reason: "vault_open_elsewhere",
        }),
        t,
      ),
    ).toBe(
      'modal.data_folder_delete.error_refused:{"vault":"Notes","reason":"error.vault_open_elsewhere"}',
    );
    expect(
      formatDataFolderDeleteError(
        new RpcError(DATA_FOLDER_ERROR_CODES.DELETE_INCOMPLETE, "left", { left: 1 }),
        t,
      ),
    ).toBe("modal.data_folder_delete.error_incomplete_one");
    expect(
      formatDataFolderDeleteError(
        new RpcError(DATA_FOLDER_ERROR_CODES.DELETE_INCOMPLETE, "left", { left: 4 }),
        t,
      ),
    ).toBe('modal.data_folder_delete.error_incomplete:{"count":4}');
    expect(
      formatDataFolderDeleteError(new RpcError(DATA_FOLDER_ERROR_CODES.DELETE_BUSY, "busy"), t),
    ).toBe("modal.data_folder_delete.error_busy");
    expect(formatDataFolderDeleteError(new Error("other"), t)).toBeNull();
  });

  it("formats deleted toast with optional kept-backups and kept-plain-text lines", () => {
    expect(formatDataFolderDeletedToast({ outsideKept: false, plainKept: 0 }, t)).toBe(
      "toast.data_folder_deleted",
    );
    expect(formatDataFolderDeletedToast({ outsideKept: true, plainKept: 1 }, t)).toBe(
      "toast.data_folder_deleted toast.data_folder_deleted_outside_kept toast.data_folder_deleted_plain_kept_one",
    );
    expect(formatDataFolderDeletedToast({ outsideKept: false, plainKept: 3 }, t)).toBe(
      'toast.data_folder_deleted toast.data_folder_deleted_plain_kept:{"count":3}',
    );
  });
});
