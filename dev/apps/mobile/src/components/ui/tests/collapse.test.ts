import { createElement, forwardRef, useImperativeHandle, type Ref } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { beforeEach, expect, it, vi } from "vitest";
import { Collapse } from "../Collapse";

const reveal = vi.hoisted(() => vi.fn());
/** Ends the height animation under way. */
const end = vi.hoisted(() => ({ run: () => {} }));

vi.mock("../RevealScrollView", () => {
  const pane = { reveal };
  return { useScrollPane: () => pane };
});
vi.mock("react-native", () => ({
  Animated: {
    Value: class {
      setValue() {}
    },
    View: "animated",
    timing: () => ({
      start: (done: (result: { finished: boolean }) => void) => {
        end.run = () => done({ finished: true });
      },
      stop: () => {},
    }),
  },
  Easing: { out: () => undefined, cubic: undefined },
  StyleSheet: { create: (styles: unknown) => styles },
  View: forwardRef(function View({ onLayout }: { onLayout?: unknown }, ref: Ref<unknown>) {
    useImperativeHandle(ref, () => "the panel");
    return createElement("view", { onLayout });
  }),
}));

/** A panel that opens, laid out and with its animation still to end. */
function open(props: { reveal?: boolean }) {
  let view!: ReactTestRenderer;
  const panel = (shown: boolean) =>
    createElement(Collapse, { ...props, open: shown, children: "panel" });
  act(() => {
    view = create(panel(false));
  });
  act(() => view.update(panel(true)));
  const body = view.root.findByType("view" as never);
  act(() => {
    body.props.onLayout({ nativeEvent: { layout: { height: 120 } } });
  });
}

beforeEach(() => {
  reveal.mockReset();
});

it("brings a panel that opens into sight, once it has its height", () => {
  open({ reveal: true });
  expect(reveal).not.toHaveBeenCalled();
  act(() => end.run());
  expect(reveal).toHaveBeenCalledExactlyOnceWith("the panel");
});

it("scrolls nothing for a group of the list that expands", () => {
  open({});
  act(() => end.run());
  expect(reveal).not.toHaveBeenCalled();
});
