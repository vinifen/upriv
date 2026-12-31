import { describe, expect, it } from "vitest";
import { normalizeStoredName } from "..";

describe("normalizeStoredName", () => {
  it("trims and collapses internal whitespace to one space", () => {
    expect(
      normalizeStoredName(
        "  TEST                   ASDF        ASD   ASD    ---ASDF89AHDUF __--=+==---  ",
      ),
    ).toBe("TEST ASDF ASD ASD ---ASDF89AHDUF __--=+==---");
    expect(normalizeStoredName("a\t\tb\nc")).toBe("a b c");
    expect(normalizeStoredName("   ")).toBe("");
    expect(normalizeStoredName("Notes")).toBe("Notes");
  });

  it("joins every kind of space, and leaves a character with no width", () => {
    expect(normalizeStoredName("a\u00a0\u3000b\u0085c")).toBe("a b c");
    expect(normalizeStoredName("a\ufeffb")).toBe("a\ufeffb");
  });

  it("composes accents written apart", () => {
    expect(normalizeStoredName("Sa\u0303o")).toBe("S\u00e3o");
  });
});
