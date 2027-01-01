import { afterEach, describe, expect, it, vi } from "vitest";
import { formatIsoDate, type DateFormat } from "../datetime";
import { baseCollator, deviceCollator, monthFormat } from "../intl";

const ISO = "2026-05-28T12:00:00.000Z";
const EN: DateFormat = { locale: "en", timeFormat: "24h", dateOrder: "day" };

// Node applies a new `TZ` to dates and Intl as soon as it is set.
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("monthFormat", () => {
  it("keeps one formatter per locale while the device stays the same", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(ISO));
    const english = monthFormat("en");
    vi.setSystemTime(Date.now() + 5_000);
    expect(monthFormat("en")).toBe(english);
    expect(monthFormat("pt-BR")).not.toBe(english);
    expect(monthFormat("pt-BR")).toBe(monthFormat("pt-BR"));
  });

  it("follows a time zone change within a second", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(ISO));
    vi.stubEnv("TZ", "UTC");
    vi.setSystemTime(Date.now() + 1_000);
    const inUtc = formatIsoDate(ISO, EN);
    expect(inUtc).toBe("28/May/2026 12:00");

    vi.stubEnv("TZ", "America/Sao_Paulo");
    vi.setSystemTime(Date.now() + 1_000);
    const inSaoPaulo = formatIsoDate(ISO, EN);
    expect(inSaoPaulo).toBe("28/May/2026 09:00");
    expect(monthFormat("en").resolvedOptions().timeZone).toBe("America/Sao_Paulo");
  });

  it("reads the device again when the clock is set back", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(ISO));
    vi.stubEnv("TZ", "UTC");
    vi.setSystemTime(Date.now() + 1_000);
    expect(monthFormat("en").resolvedOptions().timeZone).toBe("UTC");
    vi.stubEnv("TZ", "Asia/Tokyo");
    vi.setSystemTime(Date.now() - 60_000);
    expect(monthFormat("en").resolvedOptions().timeZone).toBe("Asia/Tokyo");
  });
});

describe("collators", () => {
  const names = [
    "beta",
    "Álpha",
    "alpha",
    "Gamma",
    "ALPHA",
    "éclair",
    "Eclair",
    "zeta",
    "",
    "Beta",
  ];

  it("compare as localeCompare does", () => {
    for (const a of names) {
      for (const b of names) {
        expect(Math.sign(deviceCollator().compare(a, b))).toBe(Math.sign(a.localeCompare(b)));
        expect(Math.sign(baseCollator().compare(a, b))).toBe(
          Math.sign(a.localeCompare(b, undefined, { sensitivity: "base" })),
        );
      }
    }
  });

  it("are built once while the device stays the same", () => {
    expect(deviceCollator()).toBe(deviceCollator());
    expect(baseCollator()).toBe(baseCollator());
    expect(baseCollator()).not.toBe(deviceCollator());
  });
});
