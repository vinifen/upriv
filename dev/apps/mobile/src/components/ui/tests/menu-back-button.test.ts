import { createElement, type ReactNode } from "react";
import type { GestureResponderEvent } from "react-native";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DropdownMenu } from "../DropdownMenu";
import { DropdownOverlayProvider } from "../DropdownOverlayHost";
import { Modal } from "../Modal";
import { Select } from "../Select";

/** What the screen's Back button calls, newest first, as `BackHandler` does. */
const listeners = vi.hoisted((): (() => boolean)[] => []);

vi.mock("react-native", () => {
  const animation = {
    start: (done?: (end: { finished: boolean }) => void) => done?.({ finished: true }),
  };
  return {
    Animated: {
      Value: class {
        setValue() {}
      },
      View: "animated-view",
      parallel: () => animation,
      timing: () => animation,
    },
    BackHandler: {
      addEventListener: (_event: string, listener: () => boolean) => {
        listeners.unshift(listener);
        return { remove: () => listeners.splice(listeners.indexOf(listener), 1) };
      },
    },
    Easing: { bezier: () => undefined, out: () => undefined, quad: undefined },
    InteractionManager: { runAfterInteractions: (run: () => void) => run() },
    KeyboardAvoidingView: "view",
    Modal: "rn-modal",
    Platform: { OS: "android" },
    Pressable: "pressable",
    ScrollView: "scroll-view",
    StyleSheet: { create: (styles: unknown) => styles },
    Text: "text",
    View: "view",
    useWindowDimensions: () => ({ width: 400, height: 800 }),
  };
});
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock("@/components/icons", () => ({ Icon: "icon" }));
vi.mock("@/theme", () => ({
  useTheme: () => ({ colors: { accent: "#6b8cff", onSurface: "#ffffff" }, typography: {} }),
}));
vi.mock("@/i18n", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const TOUCH = { nativeEvent: { pageX: 300, pageY: 100 } } as GestureResponderEvent;
const NODE = { measure: (done: (...box: number[]) => void) => done(0, 0, 48, 40, 300, 100) };
const ENTRY = "Open folder";

type TriggerProps = { onPress?: ((event?: GestureResponderEvent) => void) | null };
const Trigger = (_props: TriggerProps) => null;

let tree: ReactTestRenderer;
const onClose = vi.fn();

const menu = () =>
  createElement(DropdownMenu, {
    label: "Folder 2",
    trigger: createElement(Trigger),
    items: [{ id: ENTRY, label: ENTRY, onSelect: () => undefined }],
  });
const select = () =>
  createElement(Select, {
    value: "none",
    options: [
      { value: "none", label: "None" },
      { value: "low", label: "Low" },
    ],
    onChange: () => undefined,
    accessibilityLabel: "Compression",
  });
const inWindow = (children: ReactNode, dismissible = true) =>
  createElement(Modal, {
    open: true,
    size: "list",
    title: "Backups",
    onClose,
    dismissible,
    children,
  });

function render(node: ReactNode) {
  act(() => {
    tree = create(createElement(DropdownOverlayProvider, null, node), {
      createNodeMock: () => NODE,
    });
  });
}

const byType = (type: string) => (node: ReactTestInstance) => (node.type as unknown) === type;
const labelled = (label: string) =>
  tree.root.findAll(byType("pressable")).filter((row) => row.props.accessibilityLabel === label);

const openMenu = () => act(async () => tree.root.findByType(Trigger).props.onPress(TOUCH));
/** Back while a window shows goes to the window, and `BackHandler` hears nothing. */
function windowBack() {
  act(() => {
    tree.root.find(byType("rn-modal")).props.onRequestClose();
  });
}

beforeEach(() => {
  vi.stubGlobal("requestAnimationFrame", (run: () => void) => {
    run();
    return 0;
  });
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
});
afterEach(() => {
  act(() => tree.unmount());
  vi.unstubAllGlobals();
  onClose.mockReset();
});

describe("the Back button with a menu open", () => {
  it("closes the menu of a window, and the window only on the next press", async () => {
    render(inWindow(menu()));
    await openMenu();
    expect(labelled(ENTRY)).toHaveLength(1);
    windowBack();
    expect(labelled(ENTRY)).toHaveLength(0);
    expect(onClose).not.toHaveBeenCalled();
    windowBack();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("closes the list of a select the same way", async () => {
    render(inWindow(select()));
    await act(async () => labelled("Compression")[0].props.onPress(TOUCH));
    const lists = () => tree.root.findAll((node) => node.props.accessibilityRole === "list");
    expect(lists()).toHaveLength(1);
    windowBack();
    expect(lists()).toHaveLength(0);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("never closes a window that cannot be dismissed", async () => {
    render(inWindow(menu(), false));
    await openMenu();
    windowBack();
    expect(labelled(ENTRY)).toHaveLength(0);
    windowBack();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("closes a menu of the screen, and then leaves the button to the screen", async () => {
    render(menu());
    expect(listeners).toHaveLength(0);
    await openMenu();
    act(() => {
      expect(listeners[0]()).toBe(true);
    });
    expect(labelled(ENTRY)).toHaveLength(0);
    expect(listeners).toHaveLength(0);
  });
});
