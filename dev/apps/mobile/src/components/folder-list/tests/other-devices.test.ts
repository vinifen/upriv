import { createElement, useState, type ReactNode } from "react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import { APP_UNLOCKED_LIST, type AppUnlockedChoice, type DeviceGroups } from "@upriv/shared";
import { useFolderDrag, type FolderPosition } from "@upriv/shared/react";
import { OtherDevices } from "../OtherDevices";

vi.mock("react-native", () => ({
  Pressable: "pressable",
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  Text: "text",
  View: "view",
}));
vi.mock("@/components/ui", () => ({
  Button: "button",
  Collapse: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? createElement("section", null, children) : null,
  DisclosureChevron: "chevron",
  Toast: "toast",
}));
vi.mock("../parts", () => ({
  CARD_PADDING: 10,
  ListBadge: "badge",
  ListOverline: "overline",
  PlaceMark: "place",
  RowMenu: "menu",
  RowText: "row-text",
  UseAlwaysButton: "use-always",
}));
vi.mock("../RowEditor", () => ({ PositionEditor: "position-editor", RowEditor: "editor" }));
vi.mock("../FolderGrip", () => ({
  FolderGrip: "grip",
  GripRoom: "grip-room",
  rowDragStyle: () => null,
  useRowDrag: () =>
    useFolderDrag(
      () => undefined,
      () => undefined,
      () => ({ measure: () => undefined, scrollBy: () => undefined }),
    ),
}));
vi.mock("../DeviceName", () => ({ DeviceNameInput: "name-input" }));
vi.mock("../shownPath", () => ({ shownPath: (path: string) => path }));
vi.mock("@/lib/plainClipboard", () => ({ copyPlainText: vi.fn() }));
vi.mock("@/theme", () => ({ useTheme: () => ({ colors: {}, typography: {} }) }));
vi.mock("@/i18n", () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string>) =>
      params ? `${key} ${Object.values(params).join(" ")}` : key,
  }),
}));

const DESK = "b".repeat(32);
const SAVED: DeviceGroups<AppUnlockedChoice> = {
  [DESK]: {
    system: "windows",
    order: [1, "beside_data_folder"],
    next_number: 2,
    rows: [{ number: 1, name: "Drive", path: "D:\\Files" }],
  },
};

let tree: ReactTestRenderer;
afterEach(() => act(() => tree.unmount()));

function Harness({ saved = SAVED }: { saved?: DeviceGroups<AppUnlockedChoice> }) {
  const [groups, setGroups] = useState(saved);
  return createElement(OtherDevices<AppUnlockedChoice>, {
    policy: APP_UNLOCKED_LIST,
    groups,
    saved,
    here: { id: "a".repeat(32), system: "android" },
    onChange: setGroups,
  });
}

function all(type: string): ReactTestInstance[] {
  return tree.root.findAll((node) => (node.type as unknown) === type);
}
const titles = () => all("row-text").map((node) => node.props.title as string);
const button = (label: string) => all("button").find((node) => node.props.label === label);

/** Chooses an entry of the ⋯ menu named `name`. */
function choose(name: string, id: string) {
  const menu = all("menu").find((node) => node.props.name === name);
  const items = menu?.props.items as { id: string; onSelect(): void }[];
  act(() => items.find((item) => item.id === id)?.onSelect());
}

it("puts back a choice taken off another device's list", () => {
  act(() => {
    tree = create(createElement(Harness));
  });
  act(() => (all("pressable")[0]?.props as { onPress(): void }).onPress());
  const beside = "folder_list.choice.beside_data_folder";
  expect(titles()).toEqual(["Drive", beside]);
  expect(button("folder_list.action.add_choice")).toBeUndefined();

  choose(beside, "stop_using");
  const waiting = all("row-text").find((node) => node.props.title === beside);
  expect(waiting?.props.description).toBe("folder_list.choice.not_listed");

  act(() => (button("folder_list.action.add_choice")?.props as { onPress(): void }).onPress());
  expect(titles()).toEqual(["Drive", beside]);
  expect(all("row-text")[1]?.props.description).toBeUndefined();
});

it("puts a choice first with Use always in that device's list", () => {
  act(() => {
    tree = create(createElement(Harness));
  });
  act(() => (all("pressable")[0]?.props as { onPress(): void }).onPress());
  const beside = "folder_list.choice.beside_data_folder";
  for (const first of [beside, "Drive"]) {
    const button = all("use-always").find((node) => node.props.name === first);
    act(() => (button?.props as { onUse(): void }).onUse());
    expect(titles()[0]).toBe(first);
  }
});

it("moves a fixed choice to the place typed in its editor", () => {
  act(() => {
    tree = create(createElement(Harness));
  });
  act(() => (all("pressable")[0]?.props as { onPress(): void }).onPress());
  const beside = "folder_list.choice.beside_data_folder";
  expect(all("position-editor")).toHaveLength(0);
  choose(beside, "edit");
  const { position } = all("position-editor")[0]?.props as { position: FolderPosition };
  expect(position).toMatchObject({ place: 2, count: 2 });
  act(() => position.move(1));
  expect(titles()).toEqual([beside, "Drive"]);
});

it("changes the name of a folder only before that device used it", () => {
  const editor = (saved: DeviceGroups<AppUnlockedChoice>) => {
    act(() => {
      tree = create(createElement(Harness, { saved }));
    });
    act(() => (all("pressable")[0]?.props as { onPress(): void }).onPress());
    choose("Drive", "edit");
    return all("editor")[0]?.props as { nameHeld: string | null; onName(name: string): void };
  };
  const [row] = SAVED[DESK].rows;
  const used = { [DESK]: { ...SAVED[DESK], rows: [{ ...row, id: "f".repeat(32) }] } };
  expect(editor(used).nameHeld).toContain("folder_list.name.other_device");
  act(() => tree.unmount());

  const open = editor(SAVED);
  expect(open.nameHeld).toBeNull();
  act(() => open.onName("Desk drive"));
  expect(titles()[0]).toBe("Desk drive");
});
