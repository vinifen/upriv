/** @vitest-environment jsdom */
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RpcError, VAULT_ERROR_CODES } from "@upriv/shared";
import { OS_FOLDER_SYNC_POLL_MS, useOsFolderSync } from "@upriv/shared/react";

async function pass(ms: number) {
  await act(async () => {
    vi.advanceTimersByTime(ms);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("useOsFolderSync", () => {
  it("polls revision while enabled and visible, and pauses while hidden", async () => {
    const sync = vi.fn(async () => undefined);
    let visible = true;
    renderHook(() =>
      useOsFolderSync({
        enabled: true,
        sync,
        isVisible: () => visible,
      }),
    );

    await pass(OS_FOLDER_SYNC_POLL_MS);
    expect(sync).toHaveBeenCalledTimes(1);

    visible = false;
    await pass(OS_FOLDER_SYNC_POLL_MS * 2);
    expect(sync).toHaveBeenCalledTimes(1);

    visible = true;
    await pass(OS_FOLDER_SYNC_POLL_MS);
    expect(sync).toHaveBeenCalledTimes(2);
  });

  it("syncs immediately on foreground notification even when polling is disabled", async () => {
    const sync = vi.fn(async () => undefined);
    let triggerForeground: (() => void) | null = null;
    const subscribeForeground = vi.fn((cb: () => void) => {
      triggerForeground = cb;
      return () => {
        triggerForeground = null;
      };
    });

    const { unmount } = renderHook(() =>
      useOsFolderSync({
        enabled: true,
        poll: false,
        sync,
        subscribeForeground,
      }),
    );

    await pass(OS_FOLDER_SYNC_POLL_MS * 2);
    expect(sync).not.toHaveBeenCalled();

    await act(async () => {
      triggerForeground?.();
    });
    expect(sync).toHaveBeenCalledTimes(1);

    unmount();
    expect(triggerForeground).toBeNull();
  });

  it("never overlaps an in-flight sync call", async () => {
    let finish: (() => void) | null = null;
    const sync = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    renderHook(() => useOsFolderSync({ enabled: true, sync }));

    await pass(OS_FOLDER_SYNC_POLL_MS);
    expect(sync).toHaveBeenCalledTimes(1);

    await pass(OS_FOLDER_SYNC_POLL_MS * 2);
    expect(sync).toHaveBeenCalledTimes(1);

    await act(async () => {
      finish?.();
    });
    await pass(OS_FOLDER_SYNC_POLL_MS);
    expect(sync).toHaveBeenCalledTimes(2);
  });

  it("stops polling when core reports VAULT_NOT_OPEN", async () => {
    const sync = vi.fn(async () => {
      throw new RpcError(VAULT_ERROR_CODES.VAULT_NOT_OPEN, "vault not open");
    });
    renderHook(() => useOsFolderSync({ enabled: true, sync }));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(OS_FOLDER_SYNC_POLL_MS * 4);
    });
    expect(sync).toHaveBeenCalledTimes(1);
  });

  it("does nothing while disabled", async () => {
    const sync = vi.fn(async () => undefined);
    renderHook(() => useOsFolderSync({ enabled: false, sync }));
    await pass(OS_FOLDER_SYNC_POLL_MS * 3);
    expect(sync).not.toHaveBeenCalled();
  });
});
