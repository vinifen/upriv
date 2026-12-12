import { describe, expect, it } from "vitest";
import { RpcError } from "../../core-rpc/errors";
import {
  VAULT_ROOT_ERROR_CODES,
  isVaultRootGoneError,
  shouldBumpVaultRootEpoch,
  vaultRootGoneRpcError,
} from "../errors";

describe("shouldBumpVaultRootEpoch", () => {
  it("bumps the Gate for a data folder that is gone or does not answer", () => {
    for (const code of [
      VAULT_ROOT_ERROR_CODES.NOT_FOUND,
      VAULT_ROOT_ERROR_CODES.UNREACHABLE,
      "saf_unauthorized",
      "saf_invalid_tree",
    ]) {
      expect(shouldBumpVaultRootEpoch(new RpcError(code, code)), code).toBe(true);
    }
  });

  it("does not bump for vault-layer, transport, busy, or newer-file errors", () => {
    for (const code of [
      "vault_not_found",
      "wrong_password",
      "file_too_new",
      VAULT_ROOT_ERROR_CODES.IO_ERROR,
      VAULT_ROOT_ERROR_CODES.BUSY,
      VAULT_ROOT_ERROR_CODES.UNAVAILABLE,
      VAULT_ROOT_ERROR_CODES.UNRECOGNIZED,
    ]) {
      expect(shouldBumpVaultRootEpoch(new RpcError(code, code)), code).toBe(false);
    }
    expect(shouldBumpVaultRootEpoch(new Error("boom"))).toBe(false);
  });
});

describe("isVaultRootGoneError", () => {
  it("is true when the data folder in use is gone or its grant is lost", () => {
    expect(isVaultRootGoneError(vaultRootGoneRpcError())).toBe(true);
    expect(isVaultRootGoneError(new RpcError("saf_unauthorized", "grant"))).toBe(true);
  });

  it("is false for a .upriv that is not a folder, an unreachable one, and other errors", () => {
    expect(isVaultRootGoneError(new RpcError(VAULT_ROOT_ERROR_CODES.UNRECOGNIZED, "x"))).toBe(
      false,
    );
    expect(isVaultRootGoneError(new RpcError(VAULT_ROOT_ERROR_CODES.UNREACHABLE, "x"))).toBe(false);
    expect(isVaultRootGoneError(new Error("x"))).toBe(false);
  });
});
