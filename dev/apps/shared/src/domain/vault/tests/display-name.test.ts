import { describe, expect, it } from "vitest";
import { VAULT_DISPLAY_NAME_MAX_LENGTH } from "../constants";
import { liveDisplayNameError, validateDisplayName, vaultDisplayLetters } from "..";

describe("validateDisplayName", () => {
  it.each([
    ["", "empty"],
    ["   ", "empty"],
    ["bad/name", "invalid_chars"],
    ["name?", "invalid_chars"],
    ["trailing.", "trailing"],
    ["CON", "reserved"],
    ["com1", "reserved"],
  ] as const)("rejects %j with %s", (name, code) => {
    expect(validateDisplayName(name)).toBe(code);
  });

  it("accepts valid names", () => {
    expect(validateDisplayName("My Encrypted Notes")).toBeNull();
  });

  it("accepts a name at the limit and rejects one character more", () => {
    const name = "a".repeat(VAULT_DISPLAY_NAME_MAX_LENGTH);
    expect(validateDisplayName(name)).toBeNull();
    expect(validateDisplayName(`${name}b`)).toBe("too_long");
  });

  it("accepts spaces side by side, which a save joins", () => {
    expect(validateDisplayName("TEST    ASDF")).toBeNull();
  });
});

describe("liveDisplayNameError", () => {
  it("skips empty when the field is optional", () => {
    expect(liveDisplayNameError("", { allowEmpty: true })).toBeNull();
    expect(liveDisplayNameError("   ", { allowEmpty: true })).toBeNull();
  });

  it("still flags illegal characters when empty is allowed", () => {
    expect(liveDisplayNameError("asd /23", { allowEmpty: true })).toBe("invalid_chars");
  });

  it("flags empty when the field is required", () => {
    expect(liveDisplayNameError("")).toBe("empty");
  });

  it("allows in-progress spaces; persist collapses them", () => {
    expect(liveDisplayNameError("My ")).toBeNull();
    expect(liveDisplayNameError("My  Vault")).toBeNull();
    expect(liveDisplayNameError("My Vault.")).toBe("trailing");
  });
});

describe("vaultDisplayLetters", () => {
  it("uses the first character of the first two words, always uppercase", () => {
    expect(vaultDisplayLetters("My Encrypted Notes")).toBe("ME");
    expect(vaultDisplayLetters("Vault ExAmple 2")).toBe("VE");
    expect(vaultDisplayLetters("Cold Storage")).toBe("CS");
    expect(vaultDisplayLetters("2FA Secrets")).toBe("2S");
  });

  it("uses a single character when the name is one word", () => {
    expect(vaultDisplayLetters("Notes")).toBe("N");
    expect(vaultDisplayLetters("A")).toBe("A");
    expect(vaultDisplayLetters("  x  ")).toBe("X");
    expect(vaultDisplayLetters("7zip")).toBe("7");
  });

  it("is empty when the name has no words", () => {
    expect(vaultDisplayLetters("")).toBe("");
    expect(vaultDisplayLetters("   ")).toBe("");
  });
});
