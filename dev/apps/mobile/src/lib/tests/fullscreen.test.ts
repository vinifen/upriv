import { describe, expect, it, vi } from "vitest";
import { leaveFullscreen, subscribeLeaveFullscreen } from "../fullscreen";

describe("leaveFullscreen", () => {
  it("asks each viewer that fills the screen to leave it", () => {
    const image = vi.fn();
    const video = vi.fn();
    const stopImage = subscribeLeaveFullscreen(image);
    const stopVideo = subscribeLeaveFullscreen(video);
    leaveFullscreen();
    expect(image).toHaveBeenCalledTimes(1);
    expect(video).toHaveBeenCalledTimes(1);
    stopImage();
    stopVideo();
  });

  it("asks nothing of a viewer that went", () => {
    const viewer = vi.fn();
    subscribeLeaveFullscreen(viewer)();
    leaveFullscreen();
    expect(viewer).not.toHaveBeenCalled();
  });
});
