/** @vitest-environment jsdom */
import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VaultListItem } from "@upriv/shared";
import { IMPORTING_ROW_POLL_MS, useRefreshWhileImporting } from "@upriv/shared/react";

const row = (id: string, session: VaultListItem["session"]) =>
  ({ id, displayName: id, session, storageMode: "encrypted_dir" }) as VaultListItem;

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("useRefreshWhileImporting", () => {
  it("reads the list again while work this window does not run holds a row", () => {
    for (const session of ["creating", "importing"] as const) {
      const reload = vi.fn();
      const { rerender } = renderHook(
        ({ vaults }) => useRefreshWhileImporting(vaults, [], reload),
        { initialProps: { vaults: [row("notes", session)] } },
      );
      vi.advanceTimersByTime(IMPORTING_ROW_POLL_MS * 2);
      expect(reload).toHaveBeenCalledTimes(2);

      rerender({ vaults: [row("notes", null)] });
      vi.advanceTimersByTime(IMPORTING_ROW_POLL_MS * 2);
      expect(reload).toHaveBeenCalledTimes(2);
    }
  });

  it("leaves a create or an import of this window to the work that runs it", () => {
    const reload = vi.fn();
    renderHook(() =>
      useRefreshWhileImporting(
        [row("notes", "creating"), row("trip", "importing")],
        ["notes", "trip"],
        reload,
      ),
    );
    vi.advanceTimersByTime(IMPORTING_ROW_POLL_MS * 2);
    expect(reload).not.toHaveBeenCalled();
  });

  it("reads nothing for an open or closed vault", () => {
    const reload = vi.fn();
    renderHook(() => useRefreshWhileImporting([row("a", "open"), row("b", null)], [], reload));
    vi.advanceTimersByTime(IMPORTING_ROW_POLL_MS * 2);
    expect(reload).not.toHaveBeenCalled();
  });
});
