import { describe, expect, it, vi } from "vitest";
import { RpcError } from "../../core-rpc/errors";
import { CLIPBOARD_UNAVAILABLE, copyMarkedOrPlain } from "../vaultClipboard";

describe("copyMarkedOrPlain", () => {
  it("copies through core, marked, and never unmarked as well", async () => {
    const marked = vi.fn(async () => undefined);
    const plain = vi.fn(async () => undefined);
    await copyMarkedOrPlain(marked, plain);
    expect(marked).toHaveBeenCalledOnce();
    expect(plain).not.toHaveBeenCalled();
  });

  it("copies unmarked only where core has no clipboard", async () => {
    const plain = vi.fn(async () => undefined);
    await copyMarkedOrPlain(async () => {
      throw new RpcError(CLIPBOARD_UNAVAILABLE, "none");
    }, plain);
    expect(plain).toHaveBeenCalledOnce();
  });

  it("fails the copy on any other refusal, with nothing copied unmarked", async () => {
    for (const refusal of [
      new RpcError("invalid_request", "too long"),
      new RpcError("vault_not_open", "closed"),
      new Error("bridge gone"),
    ]) {
      const plain = vi.fn(async () => undefined);
      await expect(
        copyMarkedOrPlain(async () => {
          throw refusal;
        }, plain),
      ).rejects.toBe(refusal);
      expect(plain).not.toHaveBeenCalled();
    }
  });
});
