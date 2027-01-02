import { describe, expect, it } from "vitest";
import { formatIsoDate, type DateFormat } from "../../format/datetime";
import { vaultLastAccessedLabel } from "../lastAccessed";

const EN: DateFormat = { locale: "en", timeFormat: "24h", dateOrder: "day" };

describe("vaultLastAccessedLabel", () => {
  it("writes the time in the person's format", () => {
    const at = "2026-09-11T12:00:00.000Z";
    expect(vaultLastAccessedLabel({ lastAccessedAt: at }, EN)).toBe(formatIsoDate(at, EN));
  });

  it("shows a dash when no time is known", () => {
    expect(vaultLastAccessedLabel({}, EN)).toBe("—");
    expect(vaultLastAccessedLabel({ lastAccessedAt: "" }, EN)).toBe("—");
  });
});
