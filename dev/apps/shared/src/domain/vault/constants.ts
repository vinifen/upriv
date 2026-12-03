/** Max length for `[vault] note` in config.toml (SDD §3.2.2). */
export const VAULT_NOTE_MAX_LENGTH = 10_000;

/** Max length for `[vault] password_hint` (SDD §3.2.2). */
export const VAULT_PASSWORD_HINT_MAX_LENGTH = 128;

/**
 * Max length of a vault or group display name, and of the id slugified from it
 * (PRD RF-15b, RF-15c). Counted in UTF-16 code units, the same count the field uses.
 */
export const VAULT_DISPLAY_NAME_MAX_LENGTH = 64;
