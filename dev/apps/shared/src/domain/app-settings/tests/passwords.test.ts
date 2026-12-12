import { describe, expect, it } from "vitest";
import {
  DEFAULT_PASSWORD_CLIPBOARD_CLEAR_SECONDS,
  GENERATED_PASSWORD_LENGTH_MAX,
  GENERATED_PASSWORD_LENGTH_MIN,
  GENERATED_SEVEN_ZIP_PASSWORD_LENGTH,
  GENERATED_VAULT_PASSWORD_LENGTH,
  PASSWORD_CLIPBOARD_CLEAR_SECONDS_MAX,
  PASSWORD_CLIPBOARD_CLEAR_SECONDS_MIN,
  appSettingsEqual,
  createDefaultAppSettings,
  generatedPasswordEntropyBits,
  normalizeAppSettings,
  normalizePasswordSettings,
} from "..";

describe("normalizePasswordSettings", () => {
  it("falls back to defaults when missing or invalid", () => {
    expect(normalizePasswordSettings(undefined)).toEqual({
      clipboard_clear_seconds: DEFAULT_PASSWORD_CLIPBOARD_CLEAR_SECONDS,
      generated_vault_length: GENERATED_VAULT_PASSWORD_LENGTH,
      generated_seven_zip_length: GENERATED_SEVEN_ZIP_PASSWORD_LENGTH,
    });
    expect(
      normalizePasswordSettings({
        clipboard_clear_seconds: Number.NaN,
        generated_vault_length: "20",
        generated_seven_zip_length: null,
      }),
    ).toEqual({
      clipboard_clear_seconds: DEFAULT_PASSWORD_CLIPBOARD_CLEAR_SECONDS,
      generated_vault_length: GENERATED_VAULT_PASSWORD_LENGTH,
      generated_seven_zip_length: GENERATED_SEVEN_ZIP_PASSWORD_LENGTH,
    });
  });

  it("clamps timeout and generated lengths to safe bounds", () => {
    expect(
      normalizePasswordSettings({
        clipboard_clear_seconds: 1,
        generated_vault_length: 4,
        generated_seven_zip_length: 500,
      }),
    ).toEqual({
      clipboard_clear_seconds: PASSWORD_CLIPBOARD_CLEAR_SECONDS_MIN,
      generated_vault_length: GENERATED_PASSWORD_LENGTH_MIN,
      generated_seven_zip_length: GENERATED_PASSWORD_LENGTH_MAX,
    });

    expect(
      normalizePasswordSettings({
        clipboard_clear_seconds: 9999,
        generated_vault_length: 24.9,
        generated_seven_zip_length: 30,
      }),
    ).toEqual({
      clipboard_clear_seconds: PASSWORD_CLIPBOARD_CLEAR_SECONDS_MAX,
      generated_vault_length: 24,
      generated_seven_zip_length: 30,
    });
  });

  it("participates in normalizeAppSettings and appSettingsEqual", () => {
    const a = createDefaultAppSettings();
    const b = normalizeAppSettings({
      ...a,
      passwords: { ...a.passwords, clipboard_clear_seconds: 60 },
    });
    expect(appSettingsEqual(a, b)).toBe(false);
    expect(b.passwords.clipboard_clear_seconds).toBe(60);
  });
});

describe("generatedPasswordEntropyBits", () => {
  it("computes exact uniform entropy after the four-class mix rule", () => {
    expect(generatedPasswordEntropyBits(12)).toBe(73);
    expect(generatedPasswordEntropyBits(18)).toBe(110);
    expect(generatedPasswordEntropyBits(20)).toBe(122);
    expect(generatedPasswordEntropyBits(32)).toBe(195);
    expect(generatedPasswordEntropyBits(128)).toBe(782);
  });

  it("clamps lengths outside the supported range", () => {
    expect(generatedPasswordEntropyBits(4)).toBe(
      generatedPasswordEntropyBits(GENERATED_PASSWORD_LENGTH_MIN),
    );
    expect(generatedPasswordEntropyBits(999)).toBe(
      generatedPasswordEntropyBits(GENERATED_PASSWORD_LENGTH_MAX),
    );
  });
});
