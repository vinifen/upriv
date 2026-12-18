import { afterEach, describe, expect, it, vi } from "vitest";
import { QUIT_NOW_SAVE_WAIT_MS, saveThenQuit } from "../quitNow";

describe("saveThenQuit", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("quits after the save lands", async () => {
    const order: string[] = [];
    const saved = await saveThenQuit(
      async () => {
        order.push("save");
        return true;
      },
      () => order.push("quit"),
    );
    expect(saved).toBe(true);
    expect(order).toEqual(["save", "quit"]);
  });

  it("quits, and says so, when the save fails or answers that it did not save", async () => {
    const quit = vi.fn();
    expect(await saveThenQuit(async () => Promise.reject(new Error("io_error")), quit)).toBe(false);
    expect(await saveThenQuit(async () => false, quit)).toBe(false);
    expect(quit).toHaveBeenCalledTimes(2);
  });

  it("quits without waiting for a save that is stuck", async () => {
    vi.useFakeTimers();
    const quit = vi.fn();
    const result = saveThenQuit(() => new Promise<boolean>(() => {}), quit);
    await vi.advanceTimersByTimeAsync(QUIT_NOW_SAVE_WAIT_MS - 1);
    expect(quit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBe(false);
    expect(quit).toHaveBeenCalledTimes(1);
  });
});
