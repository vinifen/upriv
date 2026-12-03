/** @vitest-environment jsdom */
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { BlobsUpdate, VaultSecurityService } from "@upriv/shared";
import { useBlobsUpdateAfterOpen } from "@upriv/shared/react";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((next, fail) => {
    resolve = next;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function security(updateBlobs: (vaultId: string, job: string) => Promise<BlobsUpdate>) {
  return { updateBlobs: vi.fn(updateBlobs) };
}

/** Let every promise the pass chained settle. */
const settled = () => new Promise((done) => setTimeout(done, 0));

describe("useBlobsUpdateAfterOpen", () => {
  it("runs one pass per vault at a time, each as a job of its own", async () => {
    const answer = deferred<BlobsUpdate>();
    const service = security(() => answer.promise);
    const { result } = renderHook(() =>
      useBlobsUpdateAfterOpen(service as unknown as VaultSecurityService),
    );

    act(() => {
      result.current("notes");
      result.current("notes");
      result.current("photos");
    });
    expect(service.updateBlobs).toHaveBeenCalledTimes(2);
    expect(service.updateBlobs.mock.calls.map(([vaultId]) => vaultId)).toEqual(["notes", "photos"]);
    const [, first] = service.updateBlobs.mock.calls[0]!;
    const [, second] = service.updateBlobs.mock.calls[1]!;
    expect(first).not.toBe(second);

    await act(async () => {
      answer.resolve({ keyCopies: "done", sizes: "waiting", checks: "done" });
      await settled();
    });
    act(() => result.current("notes"));
    expect(service.updateBlobs).toHaveBeenCalledTimes(3);
  });

  it("leaves what a stop, a close, or a refusal left for the next open, and reports nothing", async () => {
    const refused = deferred<BlobsUpdate>();
    const service = security(() => refused.promise);
    const { result } = renderHook(() =>
      useBlobsUpdateAfterOpen(service as unknown as VaultSecurityService),
    );
    act(() => result.current("notes"));
    await act(async () => {
      refused.reject(new Error("closed"));
      await settled();
    });
    // The vault is free again: the next open runs the pass.
    act(() => result.current("notes"));
    expect(service.updateBlobs).toHaveBeenCalledTimes(2);
  });
});
