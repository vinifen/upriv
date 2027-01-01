import { createElement, type ReactNode } from "react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  APP_BACKUP_LIST,
  type AppBackupChoice,
  type DeviceGroups,
  type FolderState,
} from "@upriv/shared";
import { FolderList, type FolderListProps } from "../FolderList";

const safHasGrant = vi.fn(async (_uri: string): Promise<boolean | null> => true);

vi.mock("react-native", () => ({
  Pressable: "pressable",
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  Text: "text",
  View: "view",
}));
vi.mock("@/components/ui", () => ({
  Button: "button",
  Collapse: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? children : null,
}));
vi.mock("@/components/RevealPathButton", () => ({
  useRevealFolder: () => ({ locate: () => null, open: () => undefined }),
}));
vi.mock("../parts", () => ({
  CARD_PADDING: 10,
  MARK_ROOM: 28,
  ListBadge: "badge",
  PlaceMark: "place",
  RowConfirm: "row-confirm",
  RowMenu: "menu",
  RowText: "row-text",
  UseAlwaysButton: "use-always",
  looseCardStyle: () => null,
  rowCardStyle: () => null,
}));
vi.mock("../RowEditor", () => ({ PositionEditor: "position-editor", RowEditor: "editor" }));
vi.mock("../OtherDevices", () => ({ OtherDevices: "other-devices" }));
vi.mock("../DeviceName", () => ({ DeviceHeading: "device-heading" }));
vi.mock("../FolderGrip", () => ({
  FolderGrip: "grip",
  GRIP_ROOM: 20,
  GripRoom: "grip-room",
  rowDragStyle: () => null,
  useRowDrag: () => ({
    target: null,
    row: () => undefined,
    follow: () => undefined,
    position: () => ({ place: 1, count: 2, move: () => undefined }),
  }),
}));
vi.mock("../shownPath", () => ({ shownPath: (path: string) => path }));
vi.mock("@/lib/errorMessages", () => ({ mobileErrorI18nKey: () => "error.unexpected" }));
vi.mock("@/platform/native/pickedTrees", () => ({ nativePickedTrees: { forget: vi.fn() } }));
vi.mock("@/platform/native/safDataFolder", () => ({
  safHasGrant: (uri: string) => safHasGrant(uri),
}));
vi.mock("@/theme", () => ({ useTheme: () => ({ colors: {}, typography: {} }) }));
vi.mock("@/i18n", () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      [key, ...Object.values(params ?? {})].join(" "),
  }),
}));

const PHONE = "c".repeat(32);
const CARD = "content://com.android.externalstorage.documents/tree/1234-5678%3AUpriv";
const SAVED: DeviceGroups<AppBackupChoice> = {
  [PHONE]: {
    system: "android",
    order: [1, "default"],
    next_number: 2,
    rows: [{ number: 1, name: "Card", path: CARD }],
  },
};
const CHECK_AGAIN = "folder_list.action.check_again";

let tree: ReactTestRenderer;
beforeEach(() => void safHasGrant.mockResolvedValue(true));
afterEach(() => act(() => tree.unmount()));

async function show(state: FolderState, props: Partial<FolderListProps<AppBackupChoice>> = {}) {
  await act(async () => {
    tree = create(
      createElement(FolderList<AppBackupChoice>, {
        label: "Backups",
        policy: APP_BACKUP_LIST,
        groups: SAVED,
        saved: SAVED,
        here: { id: PHONE, system: "android" },
        fixed: [{ choice: "default", title: "Default folder" }],
        rowState: () => state,
        pickFolder: async () => null,
        onChange: () => undefined,
        ...props,
      }),
    );
  });
}

function all(type: string): ReactTestInstance[] {
  return tree.root.findAll((node) => (node.type as unknown) === type);
}
const texts = () => all("text").map((node) => node.props.children as string);
const labels = () => all("button").map((node) => node.props.label as string);
const press = (label: string) =>
  act(async () => {
    const button = all("button").find((node) => node.props.label === label);
    (button?.props as { onPress(): void }).onPress();
  });

it("says what to do about a saved folder that does not answer, and checks it alone", async () => {
  const onCheckAgain = vi.fn();
  await show("not_responding", { onCheckAgain });
  expect(texts()).toContain("folder_list.row.away");
  await press(CHECK_AGAIN);
  expect(onCheckAgain.mock.calls).toEqual([[CARD]]);

  await show("upriv_folder_gone");
  expect(texts()).toContain("folder_list.row.upriv_folder_gone");

  await show("missing", { lockedHint: "newer" });
  expect(texts()).not.toContain("folder_list.row.away");
  expect(labels()).toContain(CHECK_AGAIN);

  await show("no_permission");
  expect(labels()).not.toContain(CHECK_AGAIN);
});

it("names a folder with no name by its place, and one the person named as they did", async () => {
  const row = (number: number, name: string) => ({ number, name, path: `${CARD}%2F${number}` });
  const group = { ...SAVED[PHONE], next_number: 9, rows: [row(7, ""), row(8, "Folder 4")] };
  const inOrder = (order: (number | "default")[]) => ({ [PHONE]: { ...group, order } });
  const titles = () => all("row-text").map((node) => node.props.title as string);
  const t = (place: number) => `folder_list.row.unnamed ${place}`;

  const saved = inOrder([8, 7, "default"]);
  await show("ok", { saved, groups: saved });
  expect(titles()).toEqual(["Folder 4", t(2), "Default folder"]);
  await show("ok", { saved, groups: inOrder([7, 8, "default"]) });
  expect(titles()).toEqual([t(1), "Folder 4", "Default folder"]);

  // Taken off the list, it keeps the name of its saved place.
  const without = {
    [PHONE]: { ...group, order: [8, "default" as const], rows: [row(8, "Folder 4")] },
  };
  await show("ok", { saved, groups: without });
  expect(titles()).toEqual(["Folder 4", t(2), "Default folder"]);
});

it("offers Confirm alone while this phone has no access, then checks the folder", async () => {
  safHasGrant.mockResolvedValue(false);
  const onCheckAgain = vi.fn();
  const onChange = vi.fn();
  await show("missing", { onCheckAgain, onChange, pickFolder: async () => CARD });
  expect(texts()).toContain("folder_list.status.confirm_here");
  expect(texts()).not.toContain("folder_list.row.away");
  expect(labels()).not.toContain(CHECK_AGAIN);

  await press("folder_list.action.confirm_here");
  expect(onCheckAgain.mock.calls).toEqual([[CARD]]);
  expect(onChange).not.toHaveBeenCalled();
  expect(labels()).not.toContain("folder_list.action.confirm_here");
});

it("shows the name the card's folder has, and why it cannot change while it is away", async () => {
  const title = () => all("row-text")[0]?.props.title as string;
  await show("ok", { nameOf: () => ({ text: "Holiday card", locked: null, suggested: null }) });
  expect(title()).toBe("Holiday card");
  expect(all("editor")[0]?.props.nameHeld ?? null).toBeNull();

  await show("missing", { nameOf: () => ({ text: null, locked: "away", suggested: null }) });
  expect(title()).toBe("Card");
  const items = all("menu")[0]?.props.items as { id: string; onSelect(): void }[];
  act(() => items.find((item) => item.id === "edit")?.onSelect());
  expect(all("editor")[0]?.props.nameHeld).toBe("folder_list.name.away");
});
