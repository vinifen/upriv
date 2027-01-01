/** @vitest-environment jsdom */
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OPENING_COVER_FADE_MS, OPENING_COVER_MIN_MS } from "@upriv/shared";
import { TOAST_DEFAULT_MS, useOpeningCover, useToast } from "@upriv/shared/react";

describe("useToast", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("shows a message and clears after the default duration", () => {
    const { result } = renderHook(() => useToast());
    act(() => {
      result.current.show("saved");
    });
    expect(result.current.toast).toMatchObject({
      message: "saved",
      durationMs: TOAST_DEFAULT_MS,
    });

    act(() => {
      vi.advanceTimersByTime(TOAST_DEFAULT_MS);
    });
    expect(result.current.toast).toBeNull();
  });

  it("dismisses immediately and ignores a late timer", () => {
    const { result } = renderHook(() => useToast());
    act(() => {
      result.current.show("saved");
      result.current.dismiss();
    });
    expect(result.current.toast).toBeNull();
    act(() => {
      vi.advanceTimersByTime(TOAST_DEFAULT_MS);
    });
    expect(result.current.toast).toBeNull();
  });

  it("restarts the timer and changes the id when the same message repeats", () => {
    const { result } = renderHook(() => useToast(1000));
    act(() => {
      result.current.show("saved");
    });
    const firstId = result.current.toast?.id;
    act(() => {
      vi.advanceTimersByTime(600);
      result.current.show("saved");
    });
    expect(result.current.toast?.id).not.toBe(firstId);
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(result.current.toast?.message).toBe("saved");
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(result.current.toast).toBeNull();
  });

  it("keeps a zero-duration toast until dismissed", () => {
    const { result } = renderHook(() => useToast());
    act(() => {
      result.current.show("sticky", 0);
    });
    act(() => {
      vi.advanceTimersByTime(TOAST_DEFAULT_MS * 10);
    });
    expect(result.current.toast).toMatchObject({ message: "sticky", durationMs: 0 });
  });
});

describe("useToast and the cover with the icon", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  /** Two screens with a toast each, a file notice, and the cover over them. */
  const app = () =>
    renderHook(
      ({ up }: { up: boolean }) => ({
        phase: useOpeningCover(up, () => 0),
        list: useToast(),
        gate: useToast(),
        notice: useToast(12_000, { notice: true }),
      }),
      { initialProps: { up: true } },
    );
  type App = ReturnType<typeof app>["result"];
  const shown = ({ current: { list, gate, notice } }: App) =>
    [list, gate, notice].flatMap(({ toast }) => toast?.message ?? []);
  const pass = (ms: number): void => {
    act(() => {
      vi.advanceTimersByTime(ms);
    });
  };
  const goes = ({ rerender }: ReturnType<typeof app>) => {
    rerender({ up: false });
    pass(OPENING_COVER_MIN_MS);
    pass(OPENING_COVER_FADE_MS);
  };

  it("shows what came under it one at a time, a file notice last, each with its whole time", () => {
    const view = app();
    const { result } = view;
    act(() => {
      result.current.notice.show("file renamed");
      result.current.gate.show("opened");
    });
    pass(60_000);
    expect(shown(result)).toEqual([]);

    view.rerender({ up: false });
    pass(OPENING_COVER_MIN_MS);
    expect(result.current.phase).toBe("fading");
    expect(shown(result)).toEqual([]);
    pass(OPENING_COVER_FADE_MS);
    expect(shown(result)).toEqual(["opened"]);
    pass(TOAST_DEFAULT_MS - 1);
    expect(shown(result)).toEqual(["opened"]);
    pass(1);
    expect(shown(result)).toEqual(["file renamed"]);
    pass(12_000);
    expect(shown(result)).toEqual([]);
  });

  it("ends a toast the cover takes off the screen, but for a notice or one just said", () => {
    const view = app();
    const { result } = view;
    goes(view);
    act(() => {
      result.current.list.show("saved");
      result.current.notice.show("file renamed");
    });
    pass(2_000);
    act(() => result.current.gate.show("data folder lost"));
    view.rerender({ up: true });
    expect(shown(result)).toEqual([]);

    goes(view);
    expect(shown(result)).toEqual(["data folder lost"]);
    act(() => result.current.gate.dismiss());
    expect(shown(result)).toEqual(["file renamed"]);
    act(() => result.current.notice.dismiss());
    expect(shown(result)).toEqual([]);
  });

  it("does not repeat after a second cover one already on screen after the first", () => {
    const view = app();
    const { result } = view;
    act(() => result.current.gate.show("opened"));
    goes(view);
    expect(shown(result)).toEqual(["opened"]);
    pass(2_000);
    view.rerender({ up: true });
    goes(view);
    expect(shown(result)).toEqual([]);
  });

  it("drops what waits for a screen that is gone", () => {
    const view = app();
    const screen = renderHook(() => useToast());
    act(() => {
      screen.result.current.show("copied");
      view.result.current.gate.show("opened");
    });
    screen.unmount();
    goes(view);
    expect(shown(view.result)).toEqual(["opened"]);
  });
});
