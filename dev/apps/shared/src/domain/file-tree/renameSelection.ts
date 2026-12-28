/**
 * What a name field selects as it opens: the basename before the last `.`, or
 * the whole name of a new file, whose extension is the person's to type.
 */
export function renameSelection(name: string, newFile: boolean): { start: number; end: number } {
  const end = name.length;
  if (newFile) return { start: 0, end };
  if (!name || name === "." || name === "..") return { start: 0, end };
  const dot = name.lastIndexOf(".");
  // No extension, or leading-dot names (`.env`) → select all.
  if (dot <= 0) return { start: 0, end };
  return { start: 0, end: dot };
}
