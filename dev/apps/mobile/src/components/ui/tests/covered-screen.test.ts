import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { expect, it, vi } from "vitest";
import { CoveredScreen } from "../CoveredScreen";

const setFocusBlocked = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("react-native", () => ({ View: "view", findNodeHandle: () => 7 }));
vi.mock("upriv-core", () => ({ getUprivCoreNative: () => ({ setFocusBlocked }) }));

it("takes a covered screen out of reach, and puts it back", () => {
  let tree!: ReactTestRenderer;
  const show = (covered: boolean) => {
    const element = createElement(CoveredScreen, { covered, children: "list" });
    act(() => {
      if (tree) tree.update(element);
      else tree = create(element, { createNodeMock: () => ({}) });
    });
    const props = tree.root.findByType("view" as never).props as Record<string, unknown>;
    return [
      props.pointerEvents,
      props.importantForAccessibility,
      props.accessibilityElementsHidden,
      setFocusBlocked.mock.lastCall,
    ];
  };
  expect(show(false)).toEqual(["auto", "auto", false, undefined]);
  expect(show(true)).toEqual(["none", "no-hide-descendants", true, [7, true]]);
  expect(show(false)).toEqual(["auto", "auto", false, [7, false]]);
});
