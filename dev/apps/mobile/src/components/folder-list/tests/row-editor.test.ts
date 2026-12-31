import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { expect, it, vi } from "vitest";
import { RowEditor, type RowFolderEdit } from "../RowEditor";

vi.mock("react-native", () => ({
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  Text: "text",
  View: "view",
}));
vi.mock("@/components/PathField", () => ({ PathField: "path-field" }));
vi.mock("@/components/settings/settingsFields", () => ({ ThemedInput: "input" }));
vi.mock("@/components/ui", () => ({ Button: "button" }));
vi.mock("../parts", () => ({ CARD_PADDING: 10 }));
vi.mock("../shownPath", () => ({ shownPath: (path: string) => path }));
vi.mock("@/theme", () => ({ useTheme: () => ({ colors: {}, typography: {} }) }));
vi.mock("@/i18n", () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string>) =>
      params ? `${key} ${Object.values(params).join(" ")}` : key,
  }),
}));

/** The line that says how the folder is saved, if any. */
function savedAs(folder: Partial<Extract<RowFolderEdit, { kind: "typed" }>>) {
  let view!: ReactTestRenderer;
  act(() => {
    view = create(
      createElement(RowEditor, {
        position: { place: 1, count: 1, move: vi.fn() },
        name: "",
        nameHeld: null,
        onName: vi.fn(),
        folder: { kind: "typed", path: "", onPath: vi.fn(), ...folder },
      }),
    );
  });
  const texts = view.root.findAll((node) => String(node.type) === "text");
  return texts
    .map((node) => String(node.props.children))
    .filter((text) => text.startsWith("folder_list.stored"));
}

it("says how a folder is saved only when the field shows another form of it", () => {
  const address = "content://tree/primary%3ABackups";
  expect(savedAs({ path: "Backups", storedAs: address })).toEqual([
    `folder_list.stored ${address}`,
  ]);
  expect(savedAs({ path: "D:\\Backups" })).toEqual([]);
  expect(savedAs({ path: "" })).toEqual([]);
});

it("locks a name that cannot change now, with why, and else says who sees it", () => {
  const show = (nameHeld: string | null) => {
    let view!: ReactTestRenderer;
    act(() => {
      view = create(
        createElement(RowEditor, {
          position: { place: 1, count: 1, move: vi.fn() },
          name: "Card",
          nameHeld,
          onName: vi.fn(),
          folder: { kind: "typed", path: "", onPath: vi.fn() },
        }),
      );
    });
    const all = (type: string) => view.root.findAll((node) => String(node.type) === type);
    const name = all("input").find((node) => node.props.value === "Card");
    return {
      editable: name?.props.editable as boolean,
      texts: all("text").map((node) => String(node.props.children)),
    };
  };
  const open = show(null);
  expect(open.editable).toBe(true);
  expect(open.texts).toContain("folder_list.name.shared");
  const held = show("The card is away.");
  expect(held.editable).toBe(false);
  expect(held.texts).toContain("The card is away.");
  expect(held.texts).not.toContain("folder_list.name.shared");
});
