/** @vitest-environment jsdom */
import { renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useReloadAfterCopies } from "@upriv/shared/react";

it("reads the list again once the last copy ends, and not before one ran", () => {
  const reload = vi.fn();
  const { rerender } = renderHook(({ copying }) => useReloadAfterCopies(copying, reload), {
    initialProps: { copying: false },
  });
  rerender({ copying: false });
  rerender({ copying: true });
  expect(reload).not.toHaveBeenCalled();
  rerender({ copying: false });
  expect(reload).toHaveBeenCalledTimes(1);
  rerender({ copying: false });
  expect(reload).toHaveBeenCalledTimes(1);
});
