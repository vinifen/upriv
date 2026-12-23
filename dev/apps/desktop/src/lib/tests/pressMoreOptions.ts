import { fireEvent, within } from "@testing-library/react";
import { vi } from "vitest";
import { ROW_ROLE_GUARD_MS } from "@upriv/shared";

/**
 * The entries under a menu's More options ignore presses in the first
 * `ROW_ROLE_GUARD_MS` after they show up (`useMoreOptions`). Press that row of
 * the open menu in `scope` as if it was that long ago, so they take the next one.
 */
export function pressMoreOptions(scope: HTMLElement = document.body): void {
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() - ROW_ROLE_GUARD_MS);
  try {
    fireEvent.click(within(scope).getByRole("menuitem", { expanded: false, hidden: true }));
  } finally {
    clock.mockRestore();
  }
}
