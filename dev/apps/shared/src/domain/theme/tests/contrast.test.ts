import { describe, expect, it } from "vitest";
import { UI_THEMES } from "../../app-settings/types";
import { colorsForTheme, isLightTheme } from "../palettes";
import { contrast, luminance } from "./wcag";

const TEXT = 4.5;
const ICON = 3;

describe.each(UI_THEMES)("the %s palette", (theme) => {
  const colors = colorsForTheme(theme);
  const surfaces = [
    colors.surfaceContainerLow,
    colors.surfaceContainer,
    colors.surfaceContainerHigh,
  ];
  /** The lowest contrast of `text` over `bases`, each under `tint` at `alpha`. */
  const lowest = (text: string, bases: string[], tint = text, alpha = 0) =>
    Math.min(...bases.map((base) => contrast(luminance(text), luminance(tint, base, alpha))));

  it("keeps text legible on every surface", () => {
    const all = [
      ...surfaces,
      colors.background,
      colors.surfaceRowHover,
      colors.surfaceContainerHighest,
      colors.logViewerBg,
    ];
    expect(lowest(colors.onSurface, all)).toBeGreaterThanOrEqual(TEXT);
    expect(lowest(colors.onSurfaceVariant, all)).toBeGreaterThanOrEqual(TEXT);
  });

  it("keeps the text of buttons and warnings legible", () => {
    expect(lowest(colors.onPrimary, [colors.primary])).toBeGreaterThanOrEqual(TEXT);
    expect(lowest(colors.accentForeground, [colors.accent])).toBeGreaterThanOrEqual(TEXT);
    expect(lowest(colors.onErrorContainer, [colors.errorContainer])).toBeGreaterThanOrEqual(TEXT);
  });

  it("keeps links and the log's INFO legible in the accent color", () => {
    expect(lowest(colors.accent, [...surfaces, colors.logViewerBg])).toBeGreaterThanOrEqual(TEXT);
  });

  it("keeps labels and search matches legible over the accent's tints", () => {
    expect(lowest(colors.onSurface, surfaces, colors.accent, 0.3)).toBeGreaterThanOrEqual(TEXT);
  });

  it("keeps the editor's line numbers legible", () => {
    expect(lowest(colors.editorGutterMuted, [colors.surfaceContainerHigh])).toBeGreaterThanOrEqual(
      TEXT,
    );
  });

  it("shows a switch's knob on its track, on and off", () => {
    expect(lowest(colors.onPrimary, [colors.accent])).toBeGreaterThanOrEqual(ICON);
    expect(
      lowest(colors.onSurfaceVariant, [colors.surfaceContainerHighest]),
    ).toBeGreaterThanOrEqual(ICON);
  });

  it("counts as light when its background is", () => {
    expect(isLightTheme(theme)).toBe(luminance(colors.background) > 0.5);
  });
});
