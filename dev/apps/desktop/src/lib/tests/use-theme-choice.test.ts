/** @vitest-environment jsdom */
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { OTHER_THEMES, type UiTheme } from "@upriv/shared";
import { useThemeChoice } from "@upriv/shared/react";

function render(theme: UiTheme) {
  const onChange = vi.fn();
  const hook = renderHook((props: { theme: UiTheme }) => useThemeChoice(props.theme, onChange), {
    initialProps: { theme },
  });
  return { ...hook, onChange };
}

describe("useThemeChoice", () => {
  it("offers the first of the other themes while a main theme is on", () => {
    const { result } = render("dark");
    expect(result.current).toMatchObject({ other: OTHER_THEMES[0], otherChecked: false });
  });

  it("shows the theme in use when it is one of the others", () => {
    const { result } = render("coffee");
    expect(result.current).toMatchObject({ other: "coffee", otherChecked: true });
  });

  it("keeps the other theme chosen before when a main theme takes its place", () => {
    const { result, rerender, onChange } = render("coffee");
    act(() => result.current.choose("light"));
    expect(onChange).toHaveBeenLastCalledWith({ theme: "light" });
    rerender({ theme: "light" });
    expect(result.current).toMatchObject({ other: "coffee", otherChecked: false });
    act(() => result.current.choose(result.current.other));
    expect(onChange).toHaveBeenLastCalledWith({ theme: "coffee" });
  });
});
