import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PasswordInput } from "../settingsFields";

const state = vi.hoisted(() => ({
  native: null as null | {
    setPasswordShown: (tag: number, shown: boolean) => Promise<void>;
    keepOutOfKeyboardLearning: (tag: number) => Promise<void>;
  },
}));
vi.mock("upriv-core", () => ({ getUprivCoreNative: () => state.native }));
vi.mock("react-native", () => ({
  StyleSheet: { create: (styles: unknown) => styles },
  Text: "text",
  TextInput: "input",
  View: "view",
  Pressable: "button",
  Switch: "switch",
  findNodeHandle: () => 7,
}));
vi.mock("@/components/icons", () => ({ Icon: "icon" }));
vi.mock("@/platform/services", () => ({ useOptionalClipboardService: () => null }));
vi.mock("@/theme", () => ({ useTheme: () => ({ colors: { accent: "#0000ff" }, typography: {} }) }));
vi.mock("@/i18n", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

let tree: ReactTestRenderer;
const input = () => tree.root.findByType("input" as never).props as Record<string, unknown>;
const label = () =>
  tree.root
    .findAllByType("button" as never)
    .map((node) => (node.props as { accessibilityLabel: string }).accessibilityLabel);
const press = async (name: string) => {
  const button = tree.root.findByProps({ accessibilityLabel: name });
  await act(async () => (button.props as { onPress: () => void }).onPress());
};
const render = () => {
  act(() => {
    tree = create(createElement(PasswordInput, { value: "" }));
  });
};

afterEach(() => {
  act(() => tree.unmount());
  state.native = null;
});

describe("PasswordInput", () => {
  it("stays a password field for the keyboard while it shows", async () => {
    const setPasswordShown = vi.fn().mockResolvedValue(undefined);
    state.native = { setPasswordShown, keepOutOfKeyboardLearning: vi.fn() };
    render();
    await press("action.show_password");
    expect(setPasswordShown).toHaveBeenLastCalledWith(7, true);
    expect(input().secureTextEntry).toBe(true);
    await press("action.hide_password");
    expect(setPasswordShown).toHaveBeenLastCalledWith(7, false);
    expect(label()).toEqual(["action.show_password"]);
  });

  it("keeps Show on its button when the field did not show", async () => {
    state.native = {
      setPasswordShown: vi.fn().mockRejectedValue(new Error("no view")),
      keepOutOfKeyboardLearning: vi.fn(),
    };
    render();
    await press("action.show_password");
    expect(label()).toEqual(["action.show_password"]);
  });

  it("shows with no native module too", async () => {
    render();
    await press("action.show_password");
    expect(input().secureTextEntry).toBe(false);
  });

  it("asks the keyboard to learn nothing once it has the focus", () => {
    const keepOutOfKeyboardLearning = vi.fn().mockResolvedValue(undefined);
    state.native = { setPasswordShown: vi.fn(), keepOutOfKeyboardLearning };
    render();
    act(() => (input().onFocus as (event: unknown) => void)({ nativeEvent: { target: 7 } }));
    expect(keepOutOfKeyboardLearning).toHaveBeenCalledWith(7);
  });
});
