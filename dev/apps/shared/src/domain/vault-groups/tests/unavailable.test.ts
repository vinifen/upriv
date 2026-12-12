import { describe, expect, it } from "vitest";
import { RpcError } from "../../core-rpc/errors";
import { VAULT_ERROR_CODES } from "../../vault/errors/codes";
import { vaultGroupsUnavailable } from "../unavailable";

describe("vaultGroupsUnavailable", () => {
  it("tells a newer Upriv's groups apart from another failure", () => {
    expect(
      vaultGroupsUnavailable(new RpcError(VAULT_ERROR_CODES.FILE_TOO_NEW, "file_too_new")),
    ).toBe("too_new");
    expect(vaultGroupsUnavailable(new RpcError("io_error", "io_error"))).toBe("failed");
    expect(vaultGroupsUnavailable(new Error("boom"))).toBe("failed");
  });
});
