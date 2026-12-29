import { createElement, forwardRef, useImperativeHandle, type ReactNode, type Ref } from "react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import type { View } from "react-native";
import { beforeEach, expect, it, vi } from "vitest";
import { RevealedView, RevealScrollView, useScrollPane } from "../RevealScrollView";

const HEADER = 60;
const PANE = 300;
const CONTENT = 1000;

const pane = vi.hoisted(() => ({ y: 0, scrollTo: vi.fn() }));
/** Where the panel under test sits in the content. */
const panel = vi.hoisted(() => ({ y: 0, height: 0 }));

vi.mock("react-native", () => ({
  ScrollView: forwardRef(function ScrollView(
    { innerViewRef, children }: { innerViewRef: Ref<unknown>; children: ReactNode },
    ref: Ref<unknown>,
  ) {
    useImperativeHandle(ref, () => ({ scrollTo: pane.scrollTo }));
    useImperativeHandle(innerViewRef, () => ({
      measureInWindow: (report: (...box: number[]) => void) =>
        report(0, HEADER - pane.y, 100, CONTENT),
    }));
    return createElement("scroll", null, children);
  }),
  View: forwardRef(function View({ onLayout }: { onLayout?: () => void }, ref: Ref<unknown>) {
    useImperativeHandle(ref, () => ({
      measureLayout: (_: unknown, report: (...box: number[]) => void) =>
        report(0, panel.y, 100, panel.height),
    }));
    return createElement("view", { onLayout });
  }),
}));
vi.mock("@/theme/tokens", () => ({ spacing: { sm: 8 } }));

let inside: ReturnType<typeof useScrollPane>;
function Inside() {
  inside = useScrollPane();
  return null;
}

/** The pane laid out and scrolled to `y`, with `extra` in it. */
function show(y: number, extra?: ReactNode) {
  pane.y = y;
  let view!: ReactTestRenderer;
  act(() => {
    view = create(createElement(RevealScrollView, null, createElement(Inside), extra));
  });
  const [scroll] = view.root.findByType(RevealScrollView).children as ReactTestInstance[];
  const { onLayout, onScroll } = scroll?.props ?? {};
  onLayout({ nativeEvent: { layout: { height: PANE } } });
  onScroll({ nativeEvent: { contentOffset: { y } } });
  return view.root;
}

/** A view of the content, `y` below its top. */
function viewAt(y: number, height: number) {
  return {
    measureLayout: (_: unknown, report: (...box: number[]) => void) => report(0, y, 100, height),
  } as unknown as View;
}

beforeEach(() => {
  pane.scrollTo.mockReset();
});

it("scrolls only as far as it must to show a view whole", () => {
  show(200);
  inside.reveal(viewAt(250, 100));
  expect(pane.scrollTo).not.toHaveBeenCalled();
  inside.reveal(viewAt(100, 50));
  expect(pane.scrollTo).toHaveBeenLastCalledWith({ y: 92, animated: true });
  inside.reveal(viewAt(600, 100));
  expect(pane.scrollTo).toHaveBeenLastCalledWith({ y: 408, animated: true });
  inside.reveal(viewAt(100, 500));
  expect(pane.scrollTo).toHaveBeenLastCalledWith({ y: 92, animated: true });
});

it("gives a drag the pane's place on screen, and scrolls it within its content", () => {
  show(200);
  const drag = inside.dragPane();
  const report = vi.fn();
  drag.measure(report);
  expect(report).toHaveBeenCalledExactlyOnceWith(HEADER, HEADER + PANE);
  drag.scrollBy(10);
  drag.scrollBy(10);
  expect(pane.scrollTo).toHaveBeenLastCalledWith({ y: 220, animated: false });
  drag.scrollBy(5000);
  expect(pane.scrollTo).toHaveBeenLastCalledWith({ y: CONTENT - PANE, animated: false });
  drag.scrollBy(-5000);
  expect(pane.scrollTo).toHaveBeenLastCalledWith({ y: 0, animated: false });
});

it("brings a panel that opens under the fold into sight, once", () => {
  Object.assign(panel, { y: 600, height: 100 });
  const opened = show(0, createElement(RevealedView)).findByType("view" as never);
  opened.props.onLayout();
  expect(pane.scrollTo).toHaveBeenCalledExactlyOnceWith({ y: 408, animated: true });
  panel.height = 180;
  opened.props.onLayout();
  expect(pane.scrollTo).toHaveBeenCalledOnce();
});
