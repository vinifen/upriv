import {
  DEFAULT_UI_THEME,
  colorsForTheme,
  cssCustomProperties,
  isLightTheme,
  type UiTheme,
} from "@upriv/shared";

export function applyDocumentTheme(theme: UiTheme = DEFAULT_UI_THEME): void {
  const root = document.documentElement;
  root.style.colorScheme = isLightTheme(theme) ? "light" : "dark";
  const vars = cssCustomProperties(theme);
  for (const [name, value] of Object.entries(vars)) {
    root.style.setProperty(name, value);
  }
  // Electron paints the window behind the page in this color (`did-change-theme-color`).
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute("content", colorsForTheme(theme).background);
}
