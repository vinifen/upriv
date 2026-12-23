import type { VaultBinaryByteSource } from "@upriv/shared";

function blobSliceBytes(blob: Blob, start: number, end: number): Promise<Uint8Array> {
  const part = blob.slice(start, end);
  if (typeof part.arrayBuffer === "function") {
    return part.arrayBuffer().then((buf) => new Uint8Array(buf));
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error ?? new Error("read failed"));
    reader.readAsArrayBuffer(part);
  });
}

/** The bytes of a dropped or picked file that has no path on this computer. */
export function blobBinarySource(blob: Blob): VaultBinaryByteSource {
  return {
    size: blob.size,
    slice: (start, end) => blobSliceBytes(blob, start, end),
  };
}
