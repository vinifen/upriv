/** @vitest-environment jsdom */
import { createElement } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SKELETON_APPEAR_DELAY_MS } from "@upriv/shared";
import { ContentSkeleton, Skeleton } from "@/components/ui";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const drawn = () => !screen.getByRole("status").classList.contains("invisible");

describe("Skeleton", () => {
  it("holds its room from the start and draws it only for a read that lasts", () => {
    render(createElement(ContentSkeleton, { label: "Loading…" }));
    const bars = screen.getByRole("status", { name: "Loading…" }).children.length;
    expect(bars).toBeGreaterThan(0);
    expect(drawn()).toBe(false);

    act(() => void vi.advanceTimersByTime(SKELETON_APPEAR_DELAY_MS - 1));
    expect(drawn()).toBe(false);
    act(() => void vi.advanceTimersByTime(1));
    expect(drawn()).toBe(true);
    expect(screen.getByRole("status").children).toHaveLength(bars);
  });

  it("starts over for the next read when its key changes", () => {
    const view = render(createElement(Skeleton, { key: "a", label: "A" }));
    act(() => void vi.advanceTimersByTime(SKELETON_APPEAR_DELAY_MS));
    expect(drawn()).toBe(true);
    view.rerender(createElement(Skeleton, { key: "b", label: "B" }));
    expect(drawn()).toBe(false);
  });
});
