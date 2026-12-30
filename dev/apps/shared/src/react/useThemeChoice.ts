import { useState } from "react";
import { OTHER_THEMES, type UiTheme } from "../domain";

/** Keep the dropdown choice while a main radio is selected. Only the theme is saved. */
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
