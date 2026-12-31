/** The longest start of `value` of at most `maxUnits` UTF-16 units, cut between code points. */
export function utf16Prefix(value: string, maxUnits: number): string {
  let end = 0;
  for (const char of value) {
    if (end + char.length > maxUnits) break;
    end += char.length;
  }
  return value.slice(0, end);
}
