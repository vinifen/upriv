import { describe, expect, it } from "vitest";
import type { DateFormat } from "../../format/datetime";
import { vaultRowWhen } from "../rowWhen";

const EN: DateFormat = { locale: "en", timeFormat: "24h", dateOrder: "day" };

const t = (key: string, params?: Record<string, unknown>) =>
  params ? `${key}(${String(params.when)})` : key;
const VAULT = { session: null, lastAccessedAt: "", lastAccessedWhen: "2m ago" };

describe("vaultRowWhen", () => {
  it("shows only the date, and says what it is in the label", () => {
    expect(vaultRowWhen(VAULT, EN, t)).toEqual({
      text: "2m ago",
      label: "vault.last_accessed(2m ago)",
      unexpected: false,
    });
  });

  it("writes the date of a narrow row in numbers, and in full in its label", () => {
    const vault = { ...VAULT, lastAccessedAt: new Date(2026, 11, 28, 22, 58).toISOString() };
    expect(vaultRowWhen(vault, EN, t, true)).toEqual({
      text: "28/12/2026 22:58",
      label: "vault.last_accessed(28/Dec/2026 22:58)",
      unexpected: false,
    });
    expect(vaultRowWhen(vault, EN, t).text).toBe("28/Dec/2026 22:58");
  });

  it("says in the date's place that the vault closed unexpectedly", () => {
    expect(vaultRowWhen({ ...VAULT, uncleanClose: true }, EN, t)).toEqual({
      text: "vault.closed_unexpectedly",
      label: "unlock.unclean_close vault.last_accessed(2m ago)",
      unexpected: true,
    });
  });

  it("says nothing of it once the vault is open, or while it is in recovery", () => {
    for (const session of ["open", "recovery"] as const) {
      expect(vaultRowWhen({ ...VAULT, session, uncleanClose: true }, EN, t).unexpected).toBe(false);
    }
  });
});
