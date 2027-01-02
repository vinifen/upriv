import { formatIsoDate, type DateFormat } from "../format/datetime";

/** When the vault was last open, as `write` puts it, or a dash when no time is known. */
export function vaultLastAccessedLabel(
  vault: { lastAccessedAt?: string },
  dateFormat: DateFormat,
  write = formatIsoDate,
): string {
  const iso = vault.lastAccessedAt?.trim() ?? "";
  return iso ? write(iso, dateFormat) : "—";
}
