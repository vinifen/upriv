/** @vitest-environment jsdom */
import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  createDefaultWorkspaceState,
  vaultWorkspaceReducer,
  type PerFileWorkspaceState,
  type VaultWorkspaceAction,
  type VaultWorkspaceState,
} from "@upriv/shared";
import { MEDIA_POSITION_SAVE_STEP_SECONDS, useMediaPositions } from "@upriv/shared/react";

/** The hook over a workspace its dispatch writes into, as the file manager's store does. */
function renderPositions(
  openTabs: string[],
  fileStates: Record<string, PerFileWorkspaceState> = {},
) {
  let workspace: VaultWorkspaceState = { ...createDefaultWorkspaceState(), openTabs, fileStates };
  const dispatch = vi.fn((action: VaultWorkspaceAction) => {
    workspace = vaultWorkspaceReducer(workspace, action);
  });
  const view = renderHook(() => useMediaPositions(workspace, dispatch));
  return {
    dispatch,
    positions: () => view.result.current,
    saved: (path: string) => workspace.fileStates[path]?.mediaPosition,
    /** The file manager draws again, with these tabs open. */
    showTabs(tabs: string[]) {
      workspace = { ...workspace, openTabs: tabs };
      view.rerender();
    },
  };
}

describe("useMediaPositions", () => {
  it("gives a tab back where it was while its file keeps its stamp", () => {
    const { positions } = renderPositions(["/trip.mp4"]);
    expect(positions().mediaPosition("/trip.mp4", "sha256:a")).toBe(0);
    positions().keepMediaPosition("/trip.mp4", "sha256:a", 42.5);
    expect(positions().mediaPosition("/trip.mp4", "sha256:a")).toBe(42.5);
    expect(positions().mediaPosition("/trip.mp4", "sha256:b")).toBe(0);
  });

  it("starts a tab where the workspace has its file", () => {
    const { positions } = renderPositions(["/trip.mp4"], { "/trip.mp4": { mediaPosition: 754 } });
    expect(positions().mediaPosition("/trip.mp4", "sha256:a")).toBe(754);
  });

  it("puts where a player is into the workspace each step it moves, in whole seconds", () => {
    const { positions, dispatch, saved } = renderPositions(["/trip.mp4"]);
    const keep = (seconds: number) => positions().keepMediaPosition("/trip.mp4", "s", seconds);
    keep(0.3);
    keep(4);
    keep(MEDIA_POSITION_SAVE_STEP_SECONDS - 0.1);
    expect(dispatch).not.toHaveBeenCalled();
    keep(MEDIA_POSITION_SAVE_STEP_SECONDS + 0.6);
    expect(saved("/trip.mp4")).toBe(MEDIA_POSITION_SAVE_STEP_SECONDS);
    keep(MEDIA_POSITION_SAVE_STEP_SECONDS + 5);
    expect(dispatch).toHaveBeenCalledTimes(1);
    keep(2 * MEDIA_POSITION_SAVE_STEP_SECONDS + 0.2);
    expect(saved("/trip.mp4")).toBe(2 * MEDIA_POSITION_SAVE_STEP_SECONDS);
    // A seek back as far as a step is saved at once.
    keep(3.9);
    expect(saved("/trip.mp4")).toBe(3);
    expect(dispatch).toHaveBeenCalledTimes(3);
  });

  it("puts the start into the workspace once a file ends, and reads a position that is no number as the start", () => {
    const { positions, dispatch, saved } = renderPositions(["/song.mp3"], {
      "/song.mp3": { mediaPosition: 200 },
    });
    positions().keepMediaPosition("/song.mp3", "s", 0);
    expect(saved("/song.mp3")).toBe(0);
    positions().keepMediaPosition("/song.mp3", "s", 0);
    positions().keepMediaPosition("/song.mp3", "s", Number.NaN);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(positions().mediaPosition("/song.mp3", "s")).toBe(0);
  });

  it("saves where a player stopped, and where every player is before the layout is written", () => {
    const { positions, saved } = renderPositions(["/trip.mp4", "/song.mp3"], {
      "/trip.mp4": { mediaPosition: 100 },
    });
    positions().keepMediaPosition("/trip.mp4", "s", 104.8);
    positions().keepMediaPosition("/song.mp3", "s", 6.2);
    expect(saved("/trip.mp4")).toBe(100);
    expect(saved("/song.mp3")).toBeUndefined();
    positions().saveMediaPosition("/trip.mp4");
    expect(saved("/trip.mp4")).toBe(104);
    positions().keepMediaPosition("/trip.mp4", "s", 107);
    positions().saveMediaPositions();
    expect(saved("/trip.mp4")).toBe(107);
    expect(saved("/song.mp3")).toBe(6);
  });

  it("saves only a file the workspace knows, so a renamed or deleted one never comes back", () => {
    const { positions, dispatch, saved } = renderPositions([], {
      "/done.mp4": { mediaPosition: 5 },
    });
    positions().keepMediaPosition("/gone.mp4", "s", 30);
    positions().saveMediaPosition("/gone.mp4");
    expect(dispatch).not.toHaveBeenCalled();
    expect(saved("/gone.mp4")).toBeUndefined();
    positions().keepMediaPosition("/done.mp4", "s", 30);
    expect(saved("/done.mp4")).toBe(30);
  });

  it("drops what a tab held in RAM once it closes, so it starts where the workspace has it", () => {
    const { positions, saved, showTabs } = renderPositions(["/trip.mp4", "/song.mp3"]);
    positions().keepMediaPosition("/trip.mp4", "s", 12);
    positions().keepMediaPosition("/trip.mp4", "s", 15);
    positions().keepMediaPosition("/song.mp3", "s", 7);
    expect(saved("/trip.mp4")).toBe(12);
    showTabs(["/song.mp3"]);
    expect(positions().mediaPosition("/trip.mp4", "s")).toBe(12);
    expect(positions().mediaPosition("/song.mp3", "s")).toBe(7);
  });
});
