/** @vitest-environment jsdom */
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OPERATION_LIMIT_MS, RpcError } from "@upriv/shared";
import { useWindowSave } from "@upriv/shared/react";

function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function setup(windowKey: string | null = "work") {
  const calls = {
    onClose: vi.fn(),
    onNotice: vi.fn(),
    onTimeout: vi.fn(),
    onDataFolderLost: vi.fn(),
  };
  const view = renderHook(
    (props: { windowKey: string | null }) =>
      useWindowSave({
        ...calls,
        ...props,
        t: (key) => key,
        errorKey: () => "error.settings_save_failed",
      }),
    { initialProps: { windowKey } },
  );
  return { ...view, ...calls };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("useWindowSave", () => {
  it("closes the window with a toast once the save lands, and starts one at a time", async () => {
    const save = deferred();
    const work = vi.fn(() => save.promise);
    const { result, onClose, onNotice } = setup();

    act(() => {
      result.current.run(work, "saved");
      result.current.run(work, "saved");
    });
    expect(work).toHaveBeenCalledOnce();
    expect(result.current.busy).toBe(true);
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => save.resolve());
    expect(result.current.busy).toBe(false);
    expect(onClose).toHaveBeenCalledOnce();
    expect(onNotice).toHaveBeenCalledWith("saved");
  });

  it("stays open with the reason, which the next save clears", async () => {
    const { result, onClose, onNotice } = setup();

    await act(async () => result.current.run(() => Promise.reject(new Error("no")), "saved"));
    expect(result.current.failure).toBe("error.settings_save_failed");
    expect(result.current.busy).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
    expect(onNotice).not.toHaveBeenCalled();

    act(() => result.current.run(() => new Promise(() => undefined), "saved"));
    expect(result.current.failure).toBeNull();
  });

  it("reports a save whose window closed, and leaves another window alone", async () => {
    const landed = deferred();
    const failed = deferred();
    const { result, rerender, onClose, onNotice } = setup();

    act(() => result.current.run(() => landed.promise, "work saved"));
    rerender({ windowKey: "home" });
    expect(result.current.busy).toBe(false);
    act(() => result.current.run(() => failed.promise, "home saved"));

    await act(async () => landed.resolve());
    expect(onNotice).toHaveBeenCalledWith("work saved");
    expect(onClose).not.toHaveBeenCalled();
    expect(result.current.busy).toBe(true);

    rerender({ windowKey: null });
    await act(async () => failed.reject(new Error("no")));
    expect(onNotice).toHaveBeenLastCalledWith("error.settings_save_failed");
    expect(result.current.failure).toBeNull();
  });

  it("hands a lost data folder over and closes", async () => {
    const { result, onClose, onDataFolderLost, onNotice } = setup();
    const lost = new RpcError("data_folder_not_found", "gone");

    await act(async () => result.current.run(() => Promise.reject(lost), "saved"));
    expect(onDataFolderLost).toHaveBeenCalledWith(lost);
    expect(onClose).toHaveBeenCalledOnce();
    expect(onNotice).not.toHaveBeenCalled();
  });

  it("stops waiting at the limit, and a late answer changes nothing", async () => {
    vi.useFakeTimers();
    const save = deferred();
    const { result, onClose, onNotice, onTimeout } = setup();

    act(() => result.current.run(() => save.promise, "saved"));
    act(() => {
      vi.advanceTimersByTime(OPERATION_LIMIT_MS);
    });
    expect(result.current.failure).toBe("error.operation_timed_out");
    expect(result.current.busy).toBe(false);
    expect(onTimeout).toHaveBeenCalledOnce();

    await act(async () => save.resolve());
    expect(onClose).not.toHaveBeenCalled();
    expect(onNotice).not.toHaveBeenCalled();
  });
});
