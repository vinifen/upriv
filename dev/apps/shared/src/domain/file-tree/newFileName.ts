import { persistLogicalFileName } from "./fileNameValidation";

/** What follows the last dot, with a letter in it: `12.05` is a date, and `Dr. Silva` a name. */
const EXTENSION = /\.(?=[\p{N}_-]*\p{L})[\p{L}\p{N}_-]+$/u;

/** The name a new file takes from what was typed: a note (`.md`) unless it says what it is. */
export function newFileName(typed: string): string {
  const name = persistLogicalFileName(typed);
  return name === "" || EXTENSION.test(name) ? name : `${name}.md`;
}
