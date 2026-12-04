import type { I18nKey } from "../../../i18n/catalog";
import type { I18nParams } from "../../../i18n/types";
import { isRpcError } from "../../core-rpc/errors";
import { formatBytes } from "../../format/bytes";
import { VAULT_ERROR_CODES } from "./codes";

/**
 * The sizes of an `insufficient_ram` refusal: the free RAM an Argon2id
 * derive needs (its memory and the margin left to the system), and the free
 * RAM read before it, `null` when the system reports none.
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
 * message.
 */
export interface InsufficientRamOptions {
  lower?: boolean;
}

/** The sizes of an `insufficient_ram` refusal; `null` for any other error. */
export function insufficientRam(error: unknown): InsufficientRam | null {
  if (!isRpcError(error) || error.code !== VAULT_ERROR_CODES.INSUFFICIENT_RAM) return null;
  const details = error.details;
  if (typeof details !== "object" || details === null) return null;
  const { needed, available } = details as { needed?: unknown; available?: unknown };
  if (typeof needed !== "number") return null;
  return { needed, available: typeof available === "number" ? available : null };
}

/**
 * The message of an `insufficient_ram` refusal with its sizes; `null` for any
 * other error, which keeps its own message.
 */
export function insufficientRamMessage(
  error: unknown,
  { lower = false }: InsufficientRamOptions = {},
): ErrorMessage | null {
  const sizes = insufficientRam(error);
  if (!sizes) return null;
  const needed = formatBytes(sizes.needed);
  if (sizes.available === null) {
    return {
      key: lower ? "error.insufficient_ram_unread_lower" : "error.insufficient_ram_unread",
      params: { needed },
    };
  }
  return {
    key: lower ? "error.insufficient_ram_free_lower" : "error.insufficient_ram_free",
    params: { needed, available: formatBytes(sizes.available) },
  };
}

/**
 * The message an error shows: an `insufficient_ram` refusal with its sizes,
 * and any other error as `key`, the key the app's error map gave it.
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
