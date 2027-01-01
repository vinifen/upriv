import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import { UseAlwaysButton } from "../parts";

vi.mock("react-native", () => ({
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  Text: "text",
  View: "view",
}));
vi.mock("@/components/ui", () => ({
  Button: "button",
  DropdownMenu: "menu",
  ICON_BUTTON_SIZE: 40,
  IconButton: "icon-button",
}));
vi.mock("@/theme", () => ({ useTheme: () => ({ colors: {}, typography: {} }) }));
vi.mock("@/i18n", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

let tree: ReactTestRenderer;
afterEach(() => act(() => tree.unmount()));

function show(place: number, count: number, held: { disabled?: boolean; reason?: string } = {}) {
  const onUse = vi.fn();
  const position = { place, count, move: () => undefined };
  act(() => {
    tree = create(createElement(UseAlwaysButton, { name: "USB", position, onUse, ...held }));
  });
  return onUse;
}

it("shows on every card but the first, which keeps its room, and on none of a list of one", () => {
  const onUse = show(2, 3);
  const button = tree.root.findByType("icon-button" as never);
  expect(button.props.label).toBe("folder_list.action.use_always: USB");
  act(() => (button.props as { onPress(): void }).onPress());
  expect(onUse).toHaveBeenCalledOnce();
  act(() => tree.unmount());

  show(1, 3);
  const room = tree.root.findByType("view" as never);
  expect(room.props.style).toContainEqual({ width: 40 });
  act(() => tree.unmount());

  show(1, 1);
  expect(tree.toJSON()).toBeNull();
});

it("says why it waits", () => {
  show(2, 2, { disabled: true, reason: "Marked for deletion" });
  const { props } = tree.root.findByType("icon-button" as never);
  expect(props.disabled).toBe(true);
  expect(props.label).toBe("folder_list.action.use_always: USB. Marked for deletion");
});
