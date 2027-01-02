import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CodeEditor } from "../CodeEditor";

const native = vi.hoisted(() => ({
  setEmptyFieldLineHeight: vi.fn().mockResolvedValue(undefined),
  keepOutOfKeyboardLearning: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("upriv-core", () => ({ getUprivCoreNative: () => native }));
const letters = vi.hoisted(() => ({ mark: 0 }));
vi.mock("@/lib/textMetrics", () => ({ useTextMetricsMark: () => letters.mark }));
vi.mock("react-native", () => ({
  ScrollView: "scroll-view",
  StyleSheet: { create: (styles: unknown) => styles },
  Text: "text",
  TextInput: "input",
  View: "view",
}));
vi.mock("@/lib/idleActivity", () => ({ noteIdleActivity: () => undefined }));
vi.mock("@/theme", () => ({ useTheme: () => ({ colors: { accent: "#0000ff" } }) }));

let tree: ReactTestRenderer;
const input = () => tree.root.findByType("input" as never).props as Record<string, never>;
const focus = () =>
  act(() => (input().onFocus as (event: unknown) => void)({ nativeEvent: { target: 7 } }));
const editor = (content: string) =>
  createElement(CodeEditor, {
    content,
    shownContent: content,
    ariaLabel: "Edit note.md",
    wordWrap: true,
    besideOutline: false,
    matches: [],
    activeMatchIndex: -1,
    headingOffsets: [],
    onChange: () => undefined,
    onActiveHeading: () => undefined,
    onUserScroll: () => undefined,
  });
const render = (content: string) =>
  act(() => {
    tree = create(editor(content));
  });

afterEach(() => {
  act(() => tree.unmount());
  vi.clearAllMocks();
});

describe("CodeEditor", () => {
  it("gives an empty file the line height its numbers follow", () => {
    render("");
    focus();
    expect(native.setEmptyFieldLineHeight).toHaveBeenCalledWith(7, 20);
  });

  it("leaves a file with text to the height its text carries", () => {
    render("one\ntwo");
    focus();
    expect(native.setEmptyFieldLineHeight).not.toHaveBeenCalled();
  });

  it("keeps what was typed when the phone's letters change", () => {
    render("one");
    act(() => (input().onChangeText as (text: string) => void)("one draft"));
    act(() => tree.update(editor("one draft")));
    expect(input().children).toBe("one");
    letters.mark = 1;
    act(() => tree.update(editor("one draft")));
    expect(input().children).toBe("one draft");
  });
});
