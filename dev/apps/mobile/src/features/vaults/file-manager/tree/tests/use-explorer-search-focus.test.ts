import { createElement, useRef } from "react";
import type { TextInput } from "react-native";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useExplorerSearchFocus } from "../useExplorerSearchFocus";

const focus = vi.fn();
let frames: (() => void)[] = [];
let tree: ReactTestRenderer;

interface PanelProps {
  open: boolean;
  focusRef: { current: boolean };
  focusTick: number;
}

function Panel({ open, ...search }: PanelProps) {
  const inputRef = useRef<TextInput>(null);
  useExplorerSearchFocus(search, open, inputRef);
  return open ? createElement("input", { ref: inputRef }) : null;
}

const show = (props: PanelProps) =>
  act(() => {
    tree = create(createElement(Panel, props), { createNodeMock: () => ({ focus }) });
  });
const update = (props: PanelProps) => act(() => tree.update(createElement(Panel, props)));
const nextFrame = () => {
  const due = frames;
  frames = [];
  due.forEach((frame) => frame());
};

beforeEach(() => {
  focus.mockClear();
  frames = [];
  vi.stubGlobal("requestAnimationFrame", (frame: () => void) => frames.push(frame));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => {
    frames.splice(id - 1, 1);
  });
});
afterEach(() => {
  act(() => tree.unmount());
  vi.unstubAllGlobals();
});

describe("useExplorerSearchFocus", () => {
  it("focuses the field in the frame after a button opened its bar", () => {
    const focusRef = { current: false };
    show({ open: false, focusRef, focusTick: 0 });
    focusRef.current = true;
    update({ open: true, focusRef, focusTick: 1 });
    expect(focus).not.toHaveBeenCalled();
    nextFrame();
    expect(focus).toHaveBeenCalledOnce();
    expect(focusRef.current).toBe(false);
  });

  it("focuses it again when a button asks while the bar is open", () => {
    const focusRef = { current: false };
    show({ open: true, focusRef, focusTick: 0 });
    focusRef.current = true;
    update({ open: true, focusRef, focusTick: 1 });
    nextFrame();
    expect(focus).toHaveBeenCalledOnce();
  });

  it("leaves a bar the layout restored alone", () => {
    show({ open: true, focusRef: { current: false }, focusTick: 0 });
    nextFrame();
    expect(focus).not.toHaveBeenCalled();
  });

  it("asks for nothing once the bar closed before its frame", () => {
    const focusRef = { current: true };
    show({ open: true, focusRef, focusTick: 1 });
    focusRef.current = false;
    update({ open: false, focusRef, focusTick: 1 });
    nextFrame();
    expect(focus).not.toHaveBeenCalled();
  });
});
