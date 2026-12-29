import { afterEach, describe, expect, it, vi } from "vitest";
import { createServices } from "../createServices";

const bridge = vi.hoisted(() => ({ linked: false }));
vi.mock("upriv-core", () => ({ isNativeBridgeAvailable: () => bridge.linked }));
vi.mock("@/platform/native/createNativeServices", () => ({
  createNativeServices: () => "native services",
}));

describe("createServices", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("uses the core when the app carries it", () => {
    bridge.linked = true;
    vi.stubGlobal("__DEV__", false);
    expect(createServices()).toBe("native services");
  });

  it("never stands in for a missing core in a release", () => {
    bridge.linked = false;
    vi.stubGlobal("__DEV__", false);
    expect(() => createServices()).toThrow("core is missing");
  });
});
