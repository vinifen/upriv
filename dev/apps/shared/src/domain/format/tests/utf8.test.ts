import { describe, expect, it } from "vitest";
import { utf8ByteLength, utf8Prefix } from "../utf8";

describe("utf8ByteLength", () => {
  it("counts each code point by its UTF-8 width", () => {
    expect(utf8ByteLength("")).toBe(0);
    expect(utf8ByteLength("a")).toBe(1);
    expect(utf8ByteLength("é")).toBe(2);
    expect(utf8ByteLength("名")).toBe(3);
    expect(utf8ByteLength("🎉")).toBe(4);
    expect(utf8ByteLength("aé名🎉")).toBe(10);
  });

  it("matches TextEncoder on well-formed text", () => {
    const text = "Relatório 2026 — 名前 🎉";
    expect(utf8ByteLength(text)).toBe(new TextEncoder().encode(text).length);
  });
});

describe("utf8Prefix", () => {
  it("keeps the whole value when it fits", () => {
    expect(utf8Prefix("abc", 3)).toBe("abc");
    expect(utf8Prefix("abc", 10)).toBe("abc");
  });

  it("stops before a code point that would not fit", () => {
    expect(utf8Prefix("a名b", 3)).toBe("a");
    expect(utf8Prefix("a名b", 4)).toBe("a名");
    expect(utf8Prefix("🎉🎉", 7)).toBe("🎉");
    expect(utf8Prefix("🎉", 0)).toBe("");
  });
});
