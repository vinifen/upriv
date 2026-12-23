/** @vitest-environment jsdom */
import { describe, expect, it } from "vitest";
import { blobBinarySource } from "../vaultFileImport";

describe("blobBinarySource", () => {
  it("reads a file by range, so none is loaded whole", async () => {
    const file = new File([new Uint8Array([1, 2, 3, 4])], "clip.mkv", { type: "video/x-matroska" });
    const source = blobBinarySource(file);
    expect(source.size).toBe(4);
    await expect(source.slice(1, 3)).resolves.toEqual(new Uint8Array([2, 3]));
  });

  it("reads an empty file as no bytes", async () => {
    const source = blobBinarySource(new File([], "empty.dat"));
    expect(source.size).toBe(0);
    await expect(source.slice(0, 1)).resolves.toEqual(new Uint8Array());
  });
});
