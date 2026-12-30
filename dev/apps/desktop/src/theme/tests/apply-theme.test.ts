/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { UI_THEMES, colorsForTheme, isLightTheme } from "@upriv/shared";
import { applyDocumentTheme } from "@/theme";

const themeColor = () =>
  document.querySelector('meta[name="theme-color"]')?.getAttribute("content");

describe("applyDocumentTheme", () => {
  beforeEach(() => {
    document.head.innerHTML = '<meta name="theme-color" content="#081425" />';
  });
  afterEach(() => {
    document.head.innerHTML = "";
    document.documentElement.removeAttribute("style");
  });

  it.each(UI_THEMES)("gives the page and the window behind it the colors of %s", (theme) => {
    applyDocumentTheme(theme);
    const { background } = colorsForTheme(theme);
    expect(document.documentElement.style.getPropertyValue("--background")).toBe(background);
    expect(document.documentElement.style.colorScheme).toBe(isLightTheme(theme) ? "light" : "dark");
    expect(themeColor()).toBe(background);
  });
});
