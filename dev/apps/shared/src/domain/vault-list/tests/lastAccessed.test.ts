import { describe, expect, it } from "vitest";
import { formatIsoDate, type DateFormat } from "../../format/datetime";
import { vaultLastAccessedLabel } from "../lastAccessed";

const EN: DateFormat = { locale: "en", timeFormat: "24h", dateOrder: "day" };

describe("vaultLastAccessedLabel", () => {
  it("prefers a localized ISO stamp over a relative mock label", () => {
    expect(
      vaultLastAccessedLabel(
        { lastAccessedAt: "2026-09-11T12:00:00.000Z", lastAccessedWhen: "2m ago" },
        EN,
      ),
    ).toBe(formatIsoDate("2026-09-11T12:00:00.000Z", EN));
  });

  it("shows a dash when there is no stamp or label", () => {
    expect(vaultLastAccessedLabel({}, EN)).toBe("—");
  });

  it("falls back to the mock label when there is no ISO stamp", () => {
    expect(vaultLastAccessedLabel({ lastAccessedAt: "", lastAccessedWhen: "2m ago" }, EN)).toBe(
      "2m ago",
    );
  });
});
