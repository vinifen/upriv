import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { expect, it, vi } from "vitest";
import { useTextMetricsMark } from "../textMetrics";

const native = vi.hoisted(() => ({
  change: (_change: { metrics: string }): void => undefined,
  textMetrics: () => "1.0 320",
  addListener: (_event: string, listener: (change: { metrics: string }) => void) => {
    native.change = listener;
  },
}));
vi.mock("upriv-core", () => ({ getUprivCoreNative: () => native }));

it("marks each letter size of the phone, and comes back to its mark", () => {
  const seen: (number | null)[] = [];
  function Probe() {
    seen.push(useTextMetricsMark());
    return null;
  }
  act(() => void create(createElement(Probe)));
  act(() => native.change({ metrics: "1.3 320" }));
  act(() => native.change({ metrics: "1.3 360" }));
  act(() => native.change({ metrics: "1.3 360" }));
  act(() => native.change({ metrics: "1.0 320" }));
  expect(seen).toEqual([0, 1, 2, 0]);
});
