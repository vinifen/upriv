import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DATE_ORDERS,
  TIME_FORMATS,
  dateFormatSample,
  formatIsoDate,
  formatIsoDateInNumbers,
  type DateFormat,
  type DateOrder,
  type TimeFormat,
} from "../datetime";

const ISO = "2026-12-28T22:58:00.000Z";

function format(
  locale = "en",
  dateOrder: DateOrder = "day",
  timeFormat: TimeFormat = "24h",
): DateFormat {
  return { locale, dateOrder, timeFormat };
}

beforeEach(() => vi.stubEnv("TZ", "UTC"));
afterEach(() => vi.unstubAllEnvs());

describe("formatIsoDate", () => {
  it("returns the original string when the timestamp is invalid", () => {
    expect(formatIsoDate("not-a-date", format())).toBe("not-a-date");
    expect(formatIsoDateInNumbers("not-a-date", format())).toBe("not-a-date");
  });

  it.each([
    ["en", "Dec"],
    ["pt-BR", "dez"],
    ["es", "dic"],
  ])("writes each order and each hour with the month by name in %s", (locale, month) => {
    const dates: Record<DateOrder, string> = {
      day: `28/${month}/2026`,
      month: `${month}/28/2026`,
      year: `2026/${month}/28`,
    };
    const hours: Record<TimeFormat, string> = { "24h": "22:58", "12h": "10:58 PM" };
    for (const dateOrder of DATE_ORDERS) {
      for (const timeFormat of TIME_FORMATS) {
        const text = formatIsoDate(ISO, format(locale, dateOrder, timeFormat));
        expect(text).toBe(`${dates[dateOrder]} ${hours[timeFormat]}`);
      }
    }
  });

  it("writes noon and midnight as 12, and no zero before an hour with AM or PM", () => {
    const text = (time: string) =>
      formatIsoDate(`2026-12-28T${time}:00.000Z`, format("en", "day", "12h"));
    expect(text("09:05")).toBe("28/Dec/2026 9:05 AM");
    expect(text("00:07")).toBe("28/Dec/2026 12:07 AM");
    expect(text("11:59")).toBe("28/Dec/2026 11:59 AM");
    expect(text("12:00")).toBe("28/Dec/2026 12:00 PM");
    expect(text("13:00")).toBe("28/Dec/2026 1:00 PM");
  });

  it("writes three letters for every month, and two digits for the day and a 24-hour time", () => {
    for (const locale of ["en", "pt-BR", "es"]) {
      for (let month = 1; month <= 12; month += 1) {
        const iso = `2026-${String(month).padStart(2, "0")}-05T00:07:00.000Z`;
        expect(formatIsoDate(iso, format(locale))).toMatch(/^05\/\p{L}{3}\/2026 00:07$/u);
      }
    }
  });
});

describe("formatIsoDateInNumbers", () => {
  it("keeps the order and the hour, with two digits for the month", () => {
    const text = (order: DateOrder, time: TimeFormat) =>
      formatIsoDateInNumbers("2026-03-05T22:58:00.000Z", format("en", order, time));
    expect(text("day", "24h")).toBe("05/03/2026 22:58");
    expect(text("month", "24h")).toBe("03/05/2026 22:58");
    expect(text("year", "12h")).toBe("2026/03/05 10:58 PM");
  });
});

describe("dateFormatSample", () => {
  it("shows the date and the hour apart, as they are written, in any time zone", () => {
    vi.stubEnv("TZ", "Asia/Tokyo");
    expect(dateFormatSample(format("es", "year", "12h"))).toEqual({
      date: "2026/dic/28",
      hour: "10:58 PM",
    });
  });
});
