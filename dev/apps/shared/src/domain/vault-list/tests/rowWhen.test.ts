import { describe, expect, it } from "vitest";
import { vaultRowWhen } from "../rowWhen";

const t = (key: string, params?: Record<string, unknown>) =>
  params ? `${key}(${String(params.when)})` : key;
const VAULT = { session: null, lastAccessedAt: "", lastAccessedWhen: "2m ago" };

describe("vaultRowWhen", () => {
  it("shows only the date, and says what it is in the label", () => {
    expect(vaultRowWhen(VAULT, "en", t)).toEqual({
      text: "2m ago",
      label: "vault.last_accessed(2m ago)",
      unexpected: false,
    });
  });

  it("says in the date's place that the vault closed unexpectedly", () => {
    expect(vaultRowWhen({ ...VAULT, uncleanClose: true }, "en", t)).toEqual({
      text: "vault.closed_unexpectedly",
      label: "unlock.unclean_close vault.last_accessed(2m ago)",
      unexpected: true,
    });
  });

  it("says nothing of it once the vault is open, or while it is in recovery", () => {
    for (const session of ["open", "recovery"] as const) {
      expect(vaultRowWhen({ ...VAULT, session, uncleanClose: true }, "en", t).unexpected).toBe(
        false,
      );
    }
  });
});
