import type { PasswordSettingsConfig } from "./types";

export const PASSWORD_CLIPBOARD_CLEAR_SECONDS_MIN = 10;
export const PASSWORD_CLIPBOARD_CLEAR_SECONDS_MAX = 600;
export const DEFAULT_PASSWORD_CLIPBOARD_CLEAR_SECONDS = 120;

export const GENERATED_PASSWORD_LENGTH_MIN = 12;
export const GENERATED_PASSWORD_LENGTH_MAX = 128;
/** Default generated password length for vaults (`store/`, Argon2id). */
export const GENERATED_VAULT_PASSWORD_LENGTH = 18;
/** Default generated password length for `.7z` exports (no Argon2id KDF). */
export const GENERATED_SEVEN_ZIP_PASSWORD_LENGTH = 20;

/** Size of `upriv-core`'s password alphabet (24 upper + 25 lower + 8 digits + 12 symbols). */
const GENERATED_PASSWORD_ALPHABET_SIZE = 69;
const GENERATED_PASSWORD_CLASS_SIZES = [24, 25, 8, 12] as const;

export const DEFAULT_PASSWORD_SETTINGS: PasswordSettingsConfig = {
  clipboard_clear_seconds: DEFAULT_PASSWORD_CLIPBOARD_CLEAR_SECONDS,
  generated_vault_length: GENERATED_VAULT_PASSWORD_LENGTH,
  generated_seven_zip_length: GENERATED_SEVEN_ZIP_PASSWORD_LENGTH,
};

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

export function normalizePasswordSettings(raw: unknown): PasswordSettingsConfig {
  const src =
    typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : undefined;
  return {
    clipboard_clear_seconds: clampInt(
      src?.clipboard_clear_seconds,
      DEFAULT_PASSWORD_CLIPBOARD_CLEAR_SECONDS,
      PASSWORD_CLIPBOARD_CLEAR_SECONDS_MIN,
      PASSWORD_CLIPBOARD_CLEAR_SECONDS_MAX,
    ),
    generated_vault_length: clampInt(
      src?.generated_vault_length,
      GENERATED_VAULT_PASSWORD_LENGTH,
      GENERATED_PASSWORD_LENGTH_MIN,
      GENERATED_PASSWORD_LENGTH_MAX,
    ),
    generated_seven_zip_length: clampInt(
      src?.generated_seven_zip_length,
      GENERATED_SEVEN_ZIP_PASSWORD_LENGTH,
      GENERATED_PASSWORD_LENGTH_MIN,
      GENERATED_PASSWORD_LENGTH_MAX,
    ),
  };
}

/**
 * Rounded entropy (in bits) of a password drawn uniformly by `upriv-core`
 * from its 69-character alphabet with all four character classes required.
 *
 * Uses inclusion-exclusion over the four class sizes to account for the exact
 * rejection probability of `meets_mix`.
 */
export function generatedPasswordEntropyBits(length: number): number {
  const len = clampInt(
    length,
    GENERATED_VAULT_PASSWORD_LENGTH,
    GENERATED_PASSWORD_LENGTH_MIN,
    GENERATED_PASSWORD_LENGTH_MAX,
  );
  const n = GENERATED_PASSWORD_ALPHABET_SIZE;
  let acceptProb = 0;
  for (let mask = 0; mask < 1 << GENERATED_PASSWORD_CLASS_SIZES.length; mask += 1) {
    let omitted = 0;
    let bits = 0;
    for (let i = 0; i < GENERATED_PASSWORD_CLASS_SIZES.length; i += 1) {
      if ((mask & (1 << i)) !== 0) {
        omitted += GENERATED_PASSWORD_CLASS_SIZES[i];
        bits += 1;
      }
    }
    const remaining = n - omitted;
    if (remaining <= 0) continue;
    const term = (remaining / n) ** len;
    acceptProb += bits % 2 === 0 ? term : -term;
  }
  const exactBits = len * Math.log2(n) + Math.log2(Math.max(acceptProb, Number.MIN_VALUE));
  return Math.round(exactBits);
}
