import { useState } from "react";
import { OTHER_THEMES, type UiTheme } from "../domain";

/**
 * The theme cards of App settings. The window holds it, not the section, so the dropdown keeps
 * its choice while a main theme is selected, also with the section or the window closed. Only
 * the theme is saved.
 */
export function useThemeChoice(theme: UiTheme, onChange: (patch: { theme: UiTheme }) => void) {
  const active = OTHER_THEMES.find((option) => option === theme);
  const [remembered, setRemembered] = useState<(typeof OTHER_THEMES)[number]>(OTHER_THEMES[0]);
  const other = active ?? remembered;

  function choose(next: UiTheme) {
    if (active) setRemembered(active);
    onChange({ theme: next });
  }

  return { other, otherChecked: active !== undefined, choose };
}

export type ThemeChoice = ReturnType<typeof useThemeChoice>;
