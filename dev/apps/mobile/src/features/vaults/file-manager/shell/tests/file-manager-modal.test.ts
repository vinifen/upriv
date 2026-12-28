import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileManagerModal } from "../FileManagerModal";

vi.mock("react-native", () => {
  const animation = { start: () => undefined };
  return {
    Animated: {
      View: "animated-view",
      Value: class {
        setValue() {}
      },
      parallel: () => animation,
      timing: () => animation,
    },
    BackHandler: { addEventListener: () => ({ remove: () => undefined }) },
    Easing: { bezier: () => undefined },
    StyleSheet: { create: (styles: unknown) => styles },
    Text: "text",
    View: "view",
    useWindowDimensions: () => ({ width: 480, height: 800 }),
  };
});
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 24, bottom: 24, left: 0, right: 0 }),
}));
vi.mock("@/components/icons", () => ({ Icon: "icon" }));
vi.mock("@/components/ui", () => ({ IconButton: "button" }));
vi.mock("@/components/ui/ScrimDismiss", () => ({ ScrimDismiss: "scrim" }));
vi.mock("@/i18n", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("@/theme", () => ({ useTheme: () => ({ colors: {} }) }));

let tree: ReactTestRenderer;
const window = (open: boolean) =>
  createElement(FileManagerModal, {
    open,
    title: "Files",
    onMinimize: () => undefined,
    onDismiss: () => undefined,
    keepMounted: true,
    children: null,
  });
const panelHeight = () => {
  const panel = tree.root.findByProps({ accessibilityRole: "summary" });
  const styles = (panel.props as { style: { height?: number }[] }).style;
  return styles.find((style) => style.height !== undefined)?.height;
};
const layOut = (height: number) =>
  act(() => {
    const root = tree.root.findAll((node) => "onLayout" in node.props)[0];
    (root.props as { onLayout: (event: unknown) => void }).onLayout({
      nativeEvent: { layout: { height } },
    });
  });

afterEach(() => {
  act(() => tree.unmount());
  vi.unstubAllGlobals();
});

describe("FileManagerModal", () => {
  it("fits in the room the keyboard leaves", () => {
    vi.stubGlobal("requestAnimationFrame", () => 0);
    vi.stubGlobal("cancelAnimationFrame", () => undefined);
    act(() => {
      tree = create(window(true));
    });
    expect(panelHeight()).toBe(752);
    layOut(492);
    expect(panelHeight()).toBe(444);
    layOut(800);
    expect(panelHeight()).toBe(752);
  });
});
