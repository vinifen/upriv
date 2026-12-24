/** A file's text as the editor holds it: every line ends in `\n`, as a text field gives it back. */
export function editorText(text: string): string {
  return text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text;
}

/**
 * The editor's `text` with the line ending the file has in `stored`: the one
 * most of its lines use when it mixes them.
 */
export function withLineEndingOf(stored: string, text: string): string {
  const windows = stored.split("\r\n").length - 1;
  const unix = stored.split("\n").length - 1 - windows;
  const mac = stored.split("\r").length - 1 - windows;
  if (unix >= windows && unix >= mac) return text;
  return text.replace(/\n/g, windows >= mac ? "\r\n" : "\r");
}
