import fs from "node:fs";
import path from "node:path";

const FONT_FILE = /\.(ttf|otf|ttc|otc)$/i;

/** The folders Linux systems keep their fonts in, and the account's own. */
export function fontFolders(home: string): string[] {
  return [
    "/usr/share/fonts",
    "/usr/local/share/fonts",
    path.join(home, ".local/share/fonts"),
    path.join(home, ".fonts"),
  ];
}

/** The font list of the package, for a system with none: `/etc/fonts` and the font beside it. */
export function ownFontConfig(resources: string): string {
  return path.join(resources, "fonts", "fonts.conf");
}

/**
 * Whether any of `folders` holds a font. With none installed, Chromium ends
 * the process at the first character the app's own web fonts do not have, as
 * in a file's name; with one font, whichever it is, it draws a box.
 */
export function holdsFont(folders: readonly string[]): boolean {
  return folders.some((folder) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(folder, { withFileTypes: true });
    } catch {
      return false;
    }
    return (
      entries.some((entry) => !entry.isDirectory() && FONT_FILE.test(entry.name)) ||
      holdsFont(
        entries
          .filter((entry) => entry.isDirectory())
          .map((entry) => path.join(folder, entry.name)),
      )
    );
  });
}
