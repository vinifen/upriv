import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PositionEditor, RowEditor, type RowFolderEdit } from "../RowEditor";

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

describe("the Position", () => {
  const focus = vi.fn();
  /** The field of a card at place 5 of 14, and what it asks for. */
  function open() {
    const move = vi.fn();
    let view!: ReactTestRenderer;
    act(() => {
      view = create(createElement(PositionEditor, { position: { place: 5, count: 14, move } }), {
        createNodeMock: () => ({ focus }),
      });
    });
    const props = () =>
      view.root.find((node) => String(node.type) === "input").props as {
        value: string;
        selectTextOnFocus: boolean;
        onChangeText: (text: string) => void;
        onBlur: () => void;
      };
    return { move, props };
  }
  beforeEach(() => {
    vi.useFakeTimers();
    focus.mockClear();
  });
  afterEach(() => vi.useRealTimers());

  it("takes the focus back when the move took it, and joins the next digit", () => {
    const { move, props } = open();
    expect(props().selectTextOnFocus).toBe(true);
    act(() => props().onChangeText("1"));
    act(() => props().onBlur());
    expect(focus).toHaveBeenCalledOnce();
    expect(props().selectTextOnFocus).toBe(false);
    act(() => props().onChangeText("12"));
    expect(move.mock.calls).toEqual([[1], [12]]);
  });

  it("lets go of the focus when the person leaves it", () => {
    const { move, props } = open();
    act(() => props().onChangeText(""));
    act(() => props().onBlur());
    expect([props().value, move.mock.calls, focus.mock.calls]).toEqual(["5", [], []]);
    act(() => props().onChangeText("3"));
    vi.advanceTimersByTime(1_000);
    act(() => props().onBlur());
    expect(focus).not.toHaveBeenCalled();
    expect(props().selectTextOnFocus).toBe(true);
  });
});
