import { VAULT_ROW_DENSITY } from "@upriv/shared";
import { expect, it } from "vitest";
import { vaultRowLetterLimit } from "../rowLetters";

it("lets a row's letters grow only as far as its height holds them", () => {
  expect(vaultRowLetterLimit(VAULT_ROW_DENSITY.default, true)).toBeCloseTo(1.41, 1);
  expect(vaultRowLetterLimit(VAULT_ROW_DENSITY.large, true)).toBeGreaterThan(1.8);
});

it("never makes a row's letters smaller than the app's own", () => {
  expect(vaultRowLetterLimit(VAULT_ROW_DENSITY.compact, false)).toBe(1);
});
