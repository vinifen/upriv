/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement, createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PathField } from "../PathField";

vi.mock("@/components/CopyPathButton", () => ({ CopyPathButton: () => null }));
vi.mock("@/components/RevealPathButton", () => ({ RevealPathButton: () => null }));

/** How far a field can scroll: jsdom lays nothing out, so each path says it by its length. */
const scrollEnd = (path: string) => path.length * 10;

const LONG = "/media/usb/backups/upriv-backups/notes";
const LONGER = `${LONG}/saves/of/the/summer`;

function field(value: string, ref = createRef<HTMLInputElement>()) {
  return createElement(PathField, { value, onChange: () => {}, label: "Folder", ref });
}

const input = () => screen.getByLabelText<HTMLInputElement>("Folder");

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["requestAnimationFrame"] });
  vi.spyOn(HTMLInputElement.prototype, "scrollWidth", "get").mockImplementation(function (
    this: HTMLInputElement,
  ) {
    return scrollEnd(this.value);
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("PathField", () => {
  it("shows the end of a path when it opens and when the path changes", () => {
    const { rerender } = render(field(LONG));
    expect(input().scrollLeft).toBe(scrollEnd(LONG));
    rerender(field(LONGER));
    expect(input().scrollLeft).toBe(scrollEnd(LONGER));
  });

  it("shows the end again once its card moved in a list", () => {
    const { rerender } = render(field(LONG));
    // The browser scrolls the text back to its start when the field changes place.
    input().scrollLeft = 0;
    rerender(field(LONG));
    expect(input().scrollLeft).toBe(scrollEnd(LONG));
  });

  it("leaves the text alone while the person is in the field, and shows its end after", () => {
    const { rerender } = render(field(LONG));
    input().focus();
    input().scrollLeft = 0;
    rerender(field(LONGER));
    expect(input().scrollLeft).toBe(0);

    input().blur();
    // The browser scrolls the text back to its start once the field loses the focus.
    input().scrollLeft = 0;
    vi.runAllTimers();
    expect(input().scrollLeft).toBe(scrollEnd(LONGER));
  });

  it("does nothing once it is gone", () => {
    const { unmount } = render(field(LONG));
    fireEvent.blur(input());
    unmount();
    expect(() => vi.runAllTimers()).not.toThrow();
  });

  it("hands its input to the ref", () => {
    const ref = createRef<HTMLInputElement>();
    render(field(LONG, ref));
    expect(ref.current).toBe(input());
  });
});
