import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { describe, expect, it, vi } from "vitest";
import { ExplorerSearch } from "../ExplorerSearch";

vi.mock("react-native", () => ({
  Pressable: "pressable",
  StyleSheet: { create: (styles: unknown) => styles },
  View: "view",
}));
vi.mock("@/components/icons", () => ({ Icon: "icon" }));
vi.mock("@/components/ui", async () => await import("@/components/ui/IconButton"));
vi.mock("@/components/ui/AppTextInput", () => ({ AppTextInput: "input" }));
vi.mock("@/i18n", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("@/theme", () => ({ useTheme: () => ({ colors: {} }) }));

interface Box {
  height: number;
  minHeight: number;
}

describe("ExplorerSearch", () => {
  it("keeps touches on the toolbar above it out of its clear button", () => {
    const onQueryChange = vi.fn();
    let tree!: ReactTestRenderer;
    act(() => {
      tree = create(
        createElement(ExplorerSearch, { inputRef: { current: null }, query: "tom", onQueryChange }),
      );
    });
    const field = tree.root.findByType("view" as never).props.style as Box[];
    const clear = tree.root.findByType("pressable" as never).props as {
      hitSlop: { top: number; bottom: number };
      style: (state: { pressed: boolean }) => Partial<Box>[];
      onPress: () => void;
    };
    const box = Object.assign({}, ...clear.style({ pressed: false })) as Box;
    const touched = Math.max(box.height, box.minHeight) + clear.hitSlop.top + clear.hitSlop.bottom;
    expect(touched).toBeLessThanOrEqual(field[0]!.height);

    act(() => clear.onPress());
    expect(onQueryChange).toHaveBeenCalledWith("");
    act(() => tree.unmount());
  });
});
