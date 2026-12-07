/** Bytes of UTF-8 in `value`, as core counts a name. A lone surrogate counts 3. */
export function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (const char of value) bytes += codePointBytes(char);
  return bytes;
}

/** The longest start of `value` that fits in `maxBytes` of UTF-8, cut between code points. */
export function utf8Prefix(value: string, maxBytes: number): string {
  let bytes = 0;
  let end = 0;
  for (const char of value) {
    bytes += codePointBytes(char);
    if (bytes > maxBytes) break;
    end += char.length;
  }
  return value.slice(0, end);
}

function codePointBytes(char: string): number {
  const code = char.codePointAt(0) ?? 0;
  return code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
}
