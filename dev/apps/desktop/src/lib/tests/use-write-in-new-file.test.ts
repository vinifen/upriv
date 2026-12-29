/** @vitest-environment jsdom */
import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { VaultWorkspaceAction } from "@upriv/shared";
import { useWriteInNewFile } from "@upriv/shared/react";

const DONE = { type: "write_in", path: null };

function setup(writeInPath: string | null, activeTabPath: string | null, onScreen: boolean) {
  const dispatch = vi.fn<(action: VaultWorkspaceAction) => void>();
  const focusEditor = vi.fn(() => onScreen);
  const { rerender } = renderHook(() =>
    useWriteInNewFile({ writeInPath, activeTabPath }, dispatch, focusEditor),
  );
  return { dispatch, focusEditor, rerender };
}

describe("useWriteInNewFile", () => {
  it("puts the cursor in the file's text once", () => {
    const { dispatch, focusEditor } = setup("/a.md", "/a.md", true);
    expect(focusEditor).toHaveBeenCalledWith("/a.md");
    expect(dispatch.mock.calls).toEqual([[DONE]]);
  });

  it("waits for the editor to show", () => {
    const { dispatch, focusEditor, rerender } = setup("/a.md", "/a.md", false);
    rerender();
    expect(focusEditor).toHaveBeenCalledTimes(2);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("gives up once another tab is the active one", () => {
    const { dispatch, focusEditor } = setup("/a.md", "/b.md", true);
    expect(focusEditor).not.toHaveBeenCalled();
    expect(dispatch.mock.calls).toEqual([[DONE]]);
  });

  it("leaves the cursor alone while no new file waits", () => {
    const { dispatch, focusEditor } = setup(null, "/a.md", true);
    expect(focusEditor).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });
});
