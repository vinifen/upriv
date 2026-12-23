import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TextInput } from "react-native";
import { PolicyRadioOption } from "../PolicyRadioOption";

vi.mock("react-native", () => ({
  Pressable: "pressable",
  StyleSheet: { create: (styles: unknown) => styles, absoluteFill: {} },
  Text: "text",
  View: "view",
}));
vi.mock("@/theme", () => ({ useTheme: () => ({ colors: {}, typography: {} }) }));
vi.mock("@/i18n", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const focus = vi.fn();
const onSelect = vi.fn();
const primaryInputRef = { current: { focus } as unknown as TextInput };
let tree: ReactTestRenderer;

const option = (checked: boolean) =>
  createElement(PolicyRadioOption, {
    value: "a",
    checked,
    title: "A",
    primaryInputRef,
    onSelect,
  });
const press = () =>
  act(() => {
    const [card] = tree.root.findAll((node) => (node.type as unknown) === "pressable");
    (card.props as { onPress: () => void }).onPress();
  });

beforeEach(() => {
  vi.stubGlobal("requestAnimationFrame", (run: () => void) => {
    run();
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  vi.clearAllMocks();
});
afterEach(() => {
  act(() => tree.unmount());
  vi.unstubAllGlobals();
});

it("focuses its field once a press chooses it", () => {
  act(() => {
    tree = create(option(false));
  });
  press();
  expect(onSelect).toHaveBeenCalledOnce();
  act(() => tree.update(option(true)));
  expect(focus).toHaveBeenCalledOnce();
});

it("does nothing on a press while it is already chosen", () => {
  act(() => {
    tree = create(option(true));
  });
  press();
  expect(onSelect).not.toHaveBeenCalled();
  expect(focus).not.toHaveBeenCalled();
});
