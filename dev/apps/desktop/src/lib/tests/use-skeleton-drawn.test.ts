/** @vitest-environment jsdom */
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SKELETON_APPEAR_DELAY_MS } from "@upriv/shared";
import { useSkeletonDrawn } from "@upriv/shared/react";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it("draws a skeleton only once the read takes longer than a blink", () => {
  const { result } = renderHook(() => useSkeletonDrawn());
  act(() => void vi.advanceTimersByTime(SKELETON_APPEAR_DELAY_MS - 1));
  expect(result.current).toBe(false);
  act(() => void vi.advanceTimersByTime(1));
  expect(result.current).toBe(true);
});
