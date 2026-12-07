import { describe, expect, it } from "vitest";
import { RENDERER_RELOAD_GUARD_MS, shouldReloadRenderer } from "../rendererReload";

const NOW = 1_000_000;

describe("shouldReloadRenderer", () => {
  it("reloads a renderer that crashed or was killed", () => {
    for (const reason of ["crashed", "killed", "oom", "abnormal-exit"]) {
      expect(shouldReloadRenderer({ reason, quitting: false, now: NOW, lastReloadAt: null })).toBe(
        true,
      );
    }
  });

  it("does not reload while Upriv quits", () => {
    expect(
      shouldReloadRenderer({ reason: "crashed", quitting: true, now: NOW, lastReloadAt: null }),
    ).toBe(false);
  });

  it("does not reload a renderer that exited cleanly", () => {
    expect(
      shouldReloadRenderer({ reason: "clean-exit", quitting: false, now: NOW, lastReloadAt: null }),
    ).toBe(false);
  });

  it("does not reload again within the guard of the last automatic reload", () => {
    expect(
      shouldReloadRenderer({
        reason: "crashed",
        quitting: false,
        now: NOW,
        lastReloadAt: NOW - RENDERER_RELOAD_GUARD_MS + 1,
      }),
    ).toBe(false);
  });

  it("reloads again once the guard has passed", () => {
    expect(
      shouldReloadRenderer({
        reason: "crashed",
        quitting: false,
        now: NOW,
        lastReloadAt: NOW - RENDERER_RELOAD_GUARD_MS,
      }),
    ).toBe(true);
  });
});
