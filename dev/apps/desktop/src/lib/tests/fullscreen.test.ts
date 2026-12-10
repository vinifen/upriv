/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from "vitest";
import { leaveFullscreen } from "@/lib/fullscreen";

function fillScreen(element: Element | null) {
  Object.defineProperty(document, "fullscreenElement", { configurable: true, value: element });
  const exit = vi.fn(async () => undefined);
  Object.defineProperty(document, "exitFullscreen", { configurable: true, value: exit });
  return exit;
}

afterEach(() => {
  Reflect.deleteProperty(document, "fullscreenElement");
  Reflect.deleteProperty(document, "exitFullscreen");
});

describe("leaveFullscreen", () => {
  it("leaves full screen while something fills it", () => {
    const exit = fillScreen(document.createElement("video"));
    leaveFullscreen();
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it("does nothing while nothing does", () => {
    const exit = fillScreen(null);
    leaveFullscreen();
    expect(exit).not.toHaveBeenCalled();
  });

  it("takes a refusal quietly", async () => {
    const exit = fillScreen(document.createElement("div"));
    exit.mockRejectedValueOnce(new TypeError("not in full screen"));
    leaveFullscreen();
    await Promise.resolve();
    expect(exit).toHaveBeenCalledTimes(1);
  });
});
