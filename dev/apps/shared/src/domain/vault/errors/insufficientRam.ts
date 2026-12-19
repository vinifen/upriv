import type { I18nKey } from "../../../i18n/catalog";
import type { I18nParams } from "../../../i18n/types";
import { isRpcError } from "../../core-rpc/errors";
import { formatMemoryBytes } from "../../format/bytes";
import { VAULT_ERROR_CODES } from "./codes";

/**
 * The sizes of a refusal for lack of RAM: the free RAM the step needs (an
 * Argon2id derive with the margin left to the system, or one worker of a
 * `.7z` import), and the free RAM read before it, `null` when the system
 * reports none.
 */
export interface InsufficientRam {
  needed: number;
  available: number | null;
}

/** An error's message as an i18n key and its values. */
export interface ErrorMessage {
  key: I18nKey;
  params?: I18nParams;
}

/**
 * Where the person chooses the memory (the create, the Unlock effort
 * change), `lower` adds "or choose less memory" to an `insufficient_ram`
 * message. A `.7z` import's memory is the archive's, so its message has none.
 */
export interface InsufficientRamOptions {
  lower?: boolean;
}

/** The messages of a refusal: with the free RAM, and without it. */
interface RamKeys {
  free: I18nKey;
  unread: I18nKey;
}

const OPEN_KEYS: RamKeys = {
  free: "error.insufficient_ram_free",
  unread: "error.insufficient_ram_unread",
};

const LOWER_KEYS: RamKeys = {
  free: "error.insufficient_ram_free_lower",
  unread: "error.insufficient_ram_unread_lower",
};

const IMPORT_KEYS: RamKeys = {
  free: "error.insufficient_ram_import_free",
  unread: "error.insufficient_ram_import_unread",
};

const SIZED_CODES: ReadonlySet<string> = new Set([
  VAULT_ERROR_CODES.INSUFFICIENT_RAM,
  VAULT_ERROR_CODES.INSUFFICIENT_RAM_IMPORT,
]);

/**
 * The sizes of an `insufficient_ram` or `insufficient_ram_import` refusal;
 * `null` for any other error.
 */
export function insufficientRam(error: unknown): InsufficientRam | null {
  if (!isRpcError(error) || !SIZED_CODES.has(error.code)) return null;
  const details = error.details;
  if (typeof details !== "object" || details === null) return null;
  const { needed, available } = details as { needed?: unknown; available?: unknown };
  if (typeof needed !== "number") return null;
  return { needed, available: typeof available === "number" ? available : null };
}

/**
 * The message of a refusal for lack of RAM with its sizes; `null` for any
 * other error, which keeps its own message.
 */
export function insufficientRamMessage(
  error: unknown,
  { lower = false }: InsufficientRamOptions = {},
): ErrorMessage | null {
  const sizes = insufficientRam(error);
  if (!sizes) return null;
  const imported = isRpcError(error) && error.code === VAULT_ERROR_CODES.INSUFFICIENT_RAM_IMPORT;
  const keys = imported ? IMPORT_KEYS : lower ? LOWER_KEYS : OPEN_KEYS;
  const needed = formatMemoryBytes(sizes.needed);
  if (sizes.available === null) {
    return { key: keys.unread, params: { needed } };
  }
  return { key: keys.free, params: { needed, available: formatMemoryBytes(sizes.available) } };
}

/**
 * The message an error shows: a refusal for lack of RAM with its sizes, and
 * any other error as `key`, the key the app's error map gave it.
 */
export function sizedErrorMessage(
  error: unknown,
  key: I18nKey,
  options: InsufficientRamOptions = {},
): ErrorMessage {
  return insufficientRamMessage(error, options) ?? { key };
}

/** `insufficientRamMessage` translated with `t`; `null` for any other error. */
export function insufficientRamText(
  error: unknown,
  t: (key: I18nKey, params?: I18nParams) => string,
  options: InsufficientRamOptions = {},
): string | null {
  const message = insufficientRamMessage(error, options);
  return message ? t(message.key, message.params) : null;
}
