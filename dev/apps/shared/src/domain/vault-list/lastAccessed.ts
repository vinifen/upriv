import { formatIsoDate, type DateFormat } from "../format/datetime";

/** Prefer `lastAccessedAt`, as `write` puts it. Fall back to a mock relative label. */
export function vaultLastAccessedLabel(
  vault: { lastAccessedAt?: string; lastAccessedWhen?: string },
  dateFormat: DateFormat,
  write = formatIsoDate,
): string {
  const iso = vault.lastAccessedAt?.trim() ?? "";
  if (iso) return write(iso, dateFormat);
  const when = vault.lastAccessedWhen?.trim() ?? "";
  return when || "—";
}

/** Touch last-accessed fields after unlock/open. List UI formats `lastAccessedAt`. */
export function touchVaultLastAccessed(when: string): {
  lastAccessedAt: string;
  lastAccessedWhen: string;
} {
  return {
    lastAccessedAt: new Date().toISOString(),
    lastAccessedWhen: when,
  };
}
