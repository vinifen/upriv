import { describe, expect, it } from "vitest";
import { RpcError } from "../../core-rpc/errors";
import {
  DATA_FOLDER_ERROR_CODES,
  isDataFolderGoneError,
  shouldBumpDataFolderEpoch,
  dataFolderGoneRpcError,
} from "../errors";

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
