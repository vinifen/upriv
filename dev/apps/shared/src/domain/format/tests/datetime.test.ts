import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatIsoDate } from "../datetime";

describe("formatIsoDate", () => {
  beforeEach(() => vi.stubEnv("TZ", "UTC"));
  afterEach(() => vi.unstubAllEnvs());

  it("returns the original string when the timestamp is invalid", () => {
    expect(formatIsoDate("not-a-date", "en")).toBe("not-a-date");
  });

  it.each([
    ["en", "28/Dec/26 22:58"],
    ["pt-BR", "28/dez/26 22:58"],
    ["es", "28/dic/26 22:58"],
  ])("puts the day first, the month by name, and 24 hours in %s", (locale, text) => {
    expect(formatIsoDate("2026-12-28T22:58:00.000Z", locale)).toBe(text);
  });

  it("keeps one width: two digits for the day and the time, three letters for the month", () => {
    for (const locale of ["en", "pt-BR", "es"]) {
      for (let month = 1; month <= 12; month += 1) {
        const iso = `2026-${String(month).padStart(2, "0")}-05T00:07:00.000Z`;
        expect(formatIsoDate(iso, locale)).toMatch(/^05\/\p{L}{3}\/26 00:07$/u);
      }
    }
  });
});
