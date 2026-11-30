/**
 * Bytes per read of a PDF the viewer shows: a whole number of the store's
 * 256 KiB chunks (`CHUNK_SIZE` in `upriv-core`), so each read decrypts whole
 * chunks, and within one `vault_fs_read_range` (`VAULT_FS_INLINE_CHUNK_BYTES`).
 */
export const PDF_RANGE_BYTES = 1024 * 1024;

/** One read of a file: `length` bytes from `offset`. */
export interface ByteRange {
  offset: number;
  length: number;
}

/**
 * The reads that cover bytes `begin` up to `end` of a file of `size` bytes.
 * Each starts on a multiple of {@link PDF_RANGE_BYTES} and holds at most that
 * many; the last one ends at the file's end. Empty when nothing is left.
 */
export function alignedRanges(begin: number, end: number, size: number): ByteRange[] {
  const stop = Math.min(end, size);
  const ranges: ByteRange[] = [];
  if (stop <= begin) return ranges;
  let offset = Math.floor(Math.max(0, begin) / PDF_RANGE_BYTES) * PDF_RANGE_BYTES;
  for (; offset < stop; offset += PDF_RANGE_BYTES) {
    ranges.push({ offset, length: Math.min(PDF_RANGE_BYTES, size - offset) });
  }
  return ranges;
}

/**
 * Bytes `begin` up to `end` of a file of `size` bytes as one buffer, read as
 * {@link alignedRanges}: pdf.js takes each answer to a request as one chunk.
 * A read that comes back short (the file changed meanwhile) fails it.
 */
export async function readCoveringRange(
  read: (offset: number, length: number) => Promise<Uint8Array>,
  begin: number,
  end: number,
  size: number,
): Promise<Uint8Array> {
  const ranges = alignedRanges(begin, end, size);
  const parts = await Promise.all(ranges.map((range) => read(range.offset, range.length)));
  const stop = Math.min(end, size);
  const out = new Uint8Array(Math.max(0, stop - begin));
  ranges.forEach((range, index) => {
    const part = parts[index];
    if (part.byteLength !== range.length) throw new Error("pdf_range_short");
    const from = Math.max(range.offset, begin);
    const to = Math.min(range.offset + range.length, stop);
    out.set(part.subarray(from - range.offset, to - range.offset), from - begin);
  });
  return out;
}
