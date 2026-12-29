import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { yieldToPaint } from "../yieldToPaint";

describe("yieldToPaint", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("goes on at the next frame", async () => {
    vi.stubGlobal("requestAnimationFrame", (frame: () => void) => {
      frame();
      return 1;
    });
    await yieldToPaint();
  });

  it("goes on without a frame when the window is out of sight", async () => {
    vi.stubGlobal("requestAnimationFrame", () => 1);
    const done = vi.fn();
    void yieldToPaint().then(done);
    await vi.advanceTimersByTimeAsync(50);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(50);
    expect(done).toHaveBeenCalled();
  });
});
