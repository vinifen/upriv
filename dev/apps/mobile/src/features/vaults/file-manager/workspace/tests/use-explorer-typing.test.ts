import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useExplorerTyping } from "../useExplorerTyping";

const keyboard = vi.hoisted(() => ({ up: false, listeners: new Map<string, () => void>() }));
vi.mock("react-native", () => ({
  Keyboard: {
    isVisible: () => keyboard.up,
    addListener: (event: string, listener: () => void) => {
      keyboard.listeners.set(event, listener);
      return { remove: () => keyboard.listeners.delete(event) };
    },
  },
}));

let tree: ReactTestRenderer;
let state: ReturnType<typeof useExplorerTyping>;

function Workspace() {
  state = useExplorerTyping();
  return null;
}

const show = () =>
  act(() => {
    tree = create(createElement(Workspace));
  });
const send = (event: "keyboardDidShow" | "keyboardDidHide") =>
  act(() => {
    keyboard.listeners.get(event)?.();
  });
const focusIn = (pane: "explorer" | "editor") => act(() => state[pane].onFocus());

beforeEach(() => {
  keyboard.up = false;
});
afterEach(() => {
  act(() => tree.unmount());
});

describe("useExplorerTyping", () => {
  it("holds while the keyboard is up for a field of the explorer", () => {
    show();
    focusIn("explorer");
    expect(state.typing).toBe(false);
    send("keyboardDidShow");
    expect(state.typing).toBe(true);
    send("keyboardDidHide");
    expect(state.typing).toBe(false);
  });

  it("ends when the editor takes the keyboard, with no blur from the explorer", () => {
    show();
    focusIn("explorer");
    send("keyboardDidShow");
    focusIn("editor");
    expect(state.typing).toBe(false);
  });

  it("knows a keyboard that was up before it, and leaves no listener behind", () => {
    keyboard.up = true;
    show();
    focusIn("explorer");
    expect(state.typing).toBe(true);
    act(() => tree.unmount());
    expect(keyboard.listeners.size).toBe(0);
    show();
  });
});
