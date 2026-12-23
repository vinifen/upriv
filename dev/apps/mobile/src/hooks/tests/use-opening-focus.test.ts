import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useOpeningFocus } from "../useOpeningFocus";

const focus = vi.fn();
let tree: ReactTestRenderer;

function Field({ value, open }: { value: string; open?: boolean }) {
  const ref = useOpeningFocus(value, open);
  return createElement("input", { ref });
}

function show(props: { value: string; open?: boolean }) {
  act(() => {
    tree = create(createElement(Field, props), { createNodeMock: () => ({ focus }) });
  });
}

const windowShown = () =>
  act(() => {
    vi.advanceTimersByTime(100);
  });

beforeEach(() => {
  vi.useFakeTimers();
  focus.mockClear();
});
afterEach(() => {
  act(() => tree.unmount());
  vi.useRealTimers();
});

it("focuses an empty field once its window is shown, and not again while typing", () => {
  show({ value: "" });
  expect(focus).not.toHaveBeenCalled();
  windowShown();
  expect(focus).toHaveBeenCalledOnce();
  act(() => tree.update(createElement(Field, { value: "a" })));
  act(() => tree.update(createElement(Field, { value: "" })));
  windowShown();
  expect(focus).toHaveBeenCalledOnce();
});

it("leaves a field that shows up filled alone", () => {
  show({ value: "typed" });
  windowShown();
  expect(focus).not.toHaveBeenCalled();
});

it("waits for the window of a field that stays mounted, each time it opens", () => {
  show({ value: "", open: false });
  windowShown();
  expect(focus).not.toHaveBeenCalled();
  act(() => tree.update(createElement(Field, { value: "", open: true })));
  windowShown();
  expect(focus).toHaveBeenCalledOnce();
});
