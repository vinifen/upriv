/** @vitest-environment jsdom */
import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MEDIA_ACTIVITY_MS, usePlaybackActivity } from "@upriv/shared/react";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("usePlaybackActivity", () => {
  it("counts playing as activity when it starts and at each interval after", () => {
    const note = vi.fn();
    renderHook(() => usePlaybackActivity(true, note));
    expect(note).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(MEDIA_ACTIVITY_MS * 2);
    expect(note).toHaveBeenCalledTimes(3);
  });

  it("counts nothing while paused", () => {
    const note = vi.fn();
    const { rerender } = renderHook(({ playing }) => usePlaybackActivity(playing, note), {
      initialProps: { playing: false },
    });
    vi.advanceTimersByTime(MEDIA_ACTIVITY_MS * 3);
    expect(note).not.toHaveBeenCalled();
    rerender({ playing: true });
    rerender({ playing: false });
    vi.advanceTimersByTime(MEDIA_ACTIVITY_MS * 3);
    expect(note).toHaveBeenCalledTimes(1);
  });

  it("stops counting once its player goes", () => {
    const note = vi.fn();
    const { unmount } = renderHook(() => usePlaybackActivity(true, note));
    unmount();
    vi.advanceTimersByTime(MEDIA_ACTIVITY_MS * 3);
    expect(note).toHaveBeenCalledTimes(1);
  });
});
