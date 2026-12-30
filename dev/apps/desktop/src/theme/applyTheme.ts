import { DEFAULT_UI_THEME, cssCustomProperties, isLightTheme, type UiTheme } from "@upriv/shared";

export function applyDocumentTheme(theme: UiTheme = DEFAULT_UI_THEME): void {
  const root = document.documentElement;
  root.style.colorScheme = isLightTheme(theme) ? "light" : "dark";
  const vars = cssCustomProperties(theme);
  for (const [name, value] of Object.entries(vars)) {
    root.style.setProperty(name, value);
  }
}
