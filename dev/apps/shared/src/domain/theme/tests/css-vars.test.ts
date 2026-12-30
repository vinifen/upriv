import { describe, expect, it } from "vitest";
import { UI_THEMES } from "../../app-settings/types";
import { THEME_PALETTES, colorsForTheme, themeSwatches } from "../palettes";
import {
  RADII,
  CONTROL_HEIGHT_MD,
  CONTROL_WIDTH_CHROME,
  MAX_WIDTH_CONTENT,
  MAX_WIDTH_VAULT_LIST,
} from "../tokens";
import { THEME_CSS_VAR_NAMES, cssCustomProperties } from "../cssVars";

describe("cssCustomProperties", () => {
  it.each(UI_THEMES)("%s maps every palette field and radii", (theme) => {
    const vars = cssCustomProperties(theme);
    const palette = colorsForTheme(theme);

    expect(vars["--radius-xs"]).toBe(`${RADII.xs}px`);
    expect(vars["--radius-sm"]).toBe(`${RADII.sm}px`);
    expect(vars["--radius-md"]).toBe(`${RADII.md}px`);
    expect(vars["--radius-lg"]).toBe(`${RADII.lg}px`);
    expect(vars["--radius-full"]).toBe(`${RADII.full}px`);
    expect(vars["--control-height-md"]).toBe(`${CONTROL_HEIGHT_MD}px`);
    expect(vars["--control-width-chrome"]).toBe(`${CONTROL_WIDTH_CHROME}px`);
    expect(vars["--max-width-content"]).toBe(`${MAX_WIDTH_CONTENT}px`);
    expect(vars["--max-width-vault-list"]).toBe(`${MAX_WIDTH_VAULT_LIST}px`);

    for (const [field, cssName] of Object.entries(THEME_CSS_VAR_NAMES)) {
      expect(vars[cssName]).toBe(palette[field as keyof typeof palette]);
    }
  });

  it("keeps the palettes distinct", () => {
    expect(THEME_PALETTES.dark.background).toBe("#081425");
    expect(THEME_PALETTES.black.background).toBe("#000000");
    expect(THEME_PALETTES.graphite.background).toBe("#1c1c1c");
    expect(THEME_PALETTES.wine.background).toBe("#1d1016");
    expect(THEME_PALETTES.neutral.background).toBe("#282f3e");
    expect(THEME_PALETTES.amethyst.background).toBe("#191322");
    expect(THEME_PALETTES.coffee.background).toBe("#201713");
    expect(THEME_PALETTES.petrol.background).toBe("#0d1c21");
    expect(THEME_PALETTES.sand.background).toBe("#f2ebdf");
    expect(THEME_PALETTES.slate.background).toBe("#20252b");
    expect(THEME_PALETTES.amber.background).toBe("#1c180f");
    expect(themeSwatches("ice")).toEqual(["#d6f6ff", "#ffffff", "#005c91"]);
    expect(THEME_PALETTES.light.background).toBe("#d6dde8");
  });

  it("stores translucent colors as 8-digit hex, not rgba()", () => {
    for (const theme of UI_THEMES) {
      for (const value of Object.values(THEME_PALETTES[theme])) {
        expect(value).not.toMatch(/rgba?\(/i);
      }
    }
  });
});
