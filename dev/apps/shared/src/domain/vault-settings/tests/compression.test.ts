import { describe, expect, it } from "vitest";
import { COMPRESSION_PRESETS, parseCompressionPreset } from "..";

describe("parseCompressionPreset", () => {
  it.each(COMPRESSION_PRESETS)("keeps %s", (preset) => {
    expect(parseCompressionPreset(preset)).toBe(preset);
  });

  it.each([undefined, null, "", "ultra", 9, "HIGH"])("reads %s as none", (raw) => {
    expect(parseCompressionPreset(raw)).toBe("none");
  });
});
