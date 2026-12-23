import { createElement } from "react";
import type { GestureResponderEvent } from "react-native";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ROW_ROLE_GUARD_MS } from "@upriv/shared";
import { DropdownMenu, type DropdownMenuItem } from "../DropdownMenu";
import { DropdownOverlayProvider } from "../DropdownOverlayHost";

vi.mock("react-native", () => {
  /** Over as soon as it starts. */
  const animation = { start: (done?: () => void) => done?.() };
  return {
    Animated: {
      Value: class {
        setValue() {}
      },
      View: "animated-view",
      parallel: () => animation,
      timing: () => animation,
    },
    BackHandler: { addEventListener: () => ({ remove: () => undefined }) },
    Easing: { out: () => undefined, quad: undefined },
    InteractionManager: { runAfterInteractions: (run: () => void) => run() },
    Pressable: "pressable",
    ScrollView: "scroll-view",
    StyleSheet: { create: (styles: unknown) => styles },
    Text: "text",
    View: "view",
    useWindowDimensions: () => ({ width: 400, height: 800 }),
  };
});
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0 }),
}));
vi.mock("@/components/icons", () => ({ Icon: "icon" }));
vi.mock("@/theme", () => ({ useTheme: () => ({ colors: {}, typography: {} }) }));
vi.mock("@/i18n", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const MORE = "app.menu.more";
const TOUCH = { nativeEvent: { pageX: 300, pageY: 100 } } as GestureResponderEvent;
/** What every mounted `View` measures as. */
const NODE = {
  measure: (done: (...box: number[]) => void) => done(0, 0, 48, 40, 300, 100),
};

type TriggerProps = { onPress?: ((event?: GestureResponderEvent) => void) | null };
const Trigger = (_props: TriggerProps) => null;

let tree: ReactTestRenderer;

const byType = (type: string) => (node: ReactTestInstance) => (node.type as unknown) === type;

const entry = (label: string, props: Partial<DropdownMenuItem> = {}): DropdownMenuItem => ({
  id: label,
  label,
  onSelect: () => undefined,
  ...props,
});

const menu = (items: DropdownMenuItem[]) =>
  createElement(DropdownOverlayProvider, {
    children: createElement(DropdownMenu, {
      label: "Folder 2",
      trigger: createElement(Trigger),
      items,
    }),
  });

async function openMenu() {
  await act(async () => {
    tree.root.findByType(Trigger).props.onPress(TOUCH);
  });
}

async function show(...items: DropdownMenuItem[]) {
  act(() => {
    tree = create(menu(items), { createNodeMock: () => NODE });
  });
  await openMenu();
}

/** The same menu, still open, once what it offers changed. */
function change(...items: DropdownMenuItem[]) {
  act(() => {
    tree.update(menu(items));
  });
}

/** The open menu's entries, top to bottom, without its heading's X; none once it closed. */
function entries(): string[] {
  return tree.root
    .findAll(byType("pressable"))
    .map((row) => row.props.accessibilityLabel)
    .filter((label) => label !== "action.close");
}

function press(label: string) {
  const row = tree.root
    .findAll(byType("pressable"))
    .find((candidate) => candidate.props.accessibilityLabel === label);
  if (!row) throw new Error(`no entry ${label}`);
  act(() => {
    row.props.onPress();
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.stubGlobal("requestAnimationFrame", (run: () => void) => {
    run();
    return 0;
  });
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
});
afterEach(() => {
  act(() => {
    tree.unmount();
  });
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("More options in a phone's menu", () => {
  it("comes last, and puts what waits under it in its place with the menu open", async () => {
    await show(entry("Edit"), entry("Copy path", { more: true }), entry("Delete", { more: true }));
    expect(entries()).toEqual(["Edit", MORE]);
    press(MORE);
    expect(entries()).toEqual(["Edit", "Copy path", "Delete"]);
  });

  it("holds an entry that cannot be chosen now, wherever it is listed", async () => {
    await show(entry("Move up"), entry("Move down", { disabled: true }), entry("Edit"));
    expect(entries()).toEqual(["Move up", "Edit", MORE]);
    press(MORE);
    expect(entries()).toEqual(["Move up", "Edit", "Move down"]);
    const [moveDown] = tree.root
      .findAll(byType("pressable"))
      .filter((row) => row.props.accessibilityLabel === "Move down");
    expect(moveDown.props.disabled).toBe(true);
  });

  it("keeps each entry in its place while the menu is open, and reads them again next time", async () => {
    await show(entry("Edit"), entry("Export", { disabled: true }));
    change(entry("Edit", { disabled: true }), entry("Export"));
    expect(entries()).toEqual(["Edit", MORE]);

    press(MORE);
    vi.setSystemTime(Date.now() + ROW_ROLE_GUARD_MS);
    press("Export");
    expect(entries()).toEqual([]);
    await openMenu();
    expect(entries()).toEqual(["Export", MORE]);
  });

  it("keeps showing them once the menu is tall enough to scroll", async () => {
    await show(entry("Edit"), entry("Copy path", { more: true }), entry("Delete", { more: true }));
    press(MORE);
    const body = tree.root
      .find(byType("animated-view"))
      .find((node) => byType("view")(node) && Boolean(node.props.onLayout));
    act(() => {
      body.props.onLayout({ nativeEvent: { layout: { height: 2000 } } });
    });
    expect(tree.root.findAll(byType("scroll-view"))).toHaveLength(1);
    expect(entries()).toEqual(["Edit", "Copy path", "Delete"]);
  });

  it("ignores the second half of a double press, then takes the next one", async () => {
    const onDelete = vi.fn();
    await show(entry("Edit"), entry("Delete", { more: true, onSelect: onDelete }));
    press(MORE);
    press("Delete");
    expect(onDelete).not.toHaveBeenCalled();
    expect(entries()).toEqual(["Edit", "Delete"]);

    vi.setSystemTime(Date.now() + ROW_ROLE_GUARD_MS);
    press("Delete");
    expect(onDelete).toHaveBeenCalledOnce();
    expect(entries()).toEqual([]);
  });

  it("starts closed each time the menu opens", async () => {
    await show(entry("Edit"), entry("Delete", { more: true }));
    press(MORE);
    vi.setSystemTime(Date.now() + ROW_ROLE_GUARD_MS);
    press("Edit");
    expect(entries()).toEqual([]);
    await openMenu();
    expect(entries()).toEqual(["Edit", MORE]);
  });

  it("is not there when nothing waits, or when nothing else would show", async () => {
    await show(entry("Edit"));
    expect(entries()).toEqual(["Edit"]);
    act(() => {
      tree.unmount();
    });
    await show(entry("Delete", { more: true }), entry("Export", { disabled: true }));
    expect(entries()).toEqual(["Delete", "Export"]);
  });
});
