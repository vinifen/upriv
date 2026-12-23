import type { I18nCatalog, I18nKey } from "./catalog";
import { interpolate } from "./interpolate";
import type { I18nParams } from "./types";

/** The `t` of a loaded catalog. A key it does not hold reads as the key. */
export function catalogTranslator(
  catalog: I18nCatalog,
): (key: I18nKey, params?: I18nParams) => string {
  return (key, params) => interpolate(catalog[key] ?? key, params);
}
