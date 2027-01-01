import { formatIsoDateInNumbers, type DateFormat } from "../format/datetime";
import type { InfoTranslate } from "../info/types";
import { vaultLastAccessedLabel } from "./lastAccessed";
import type { VaultListItem } from "./types";

export interface VaultRowWhen {
  /** The text beside the row's status. */
  text: string;
  /** The whole of it, for a tooltip or a screen reader. */
  label: string;
  /** Upriv did not lock the vault the last time, which the text says in the date's place. */
  unexpected: boolean;
}

/**
 * What a vault's row says beside its status: the date it was last open, with
 * no words, or that it closed unexpectedly. A `narrow` row has the date in
 * numbers, which takes less room; its label has the date in full.
 */
export function vaultRowWhen(
  vault: Pick<VaultListItem, "session" | "uncleanClose" | "lastAccessedAt" | "lastAccessedWhen">,
  dateFormat: DateFormat,
  t: InfoTranslate,
  narrow = false,
): VaultRowWhen {
  const accessed = t("vault.last_accessed", { when: vaultLastAccessedLabel(vault, dateFormat) });
  if (vault.session !== null || vault.uncleanClose !== true) {
    const write = narrow ? formatIsoDateInNumbers : undefined;
    const text = vaultLastAccessedLabel(vault, dateFormat, write);
    return { text, label: accessed, unexpected: false };
  }
  const label = `${t("unlock.unclean_close")} ${accessed}`;
  return { text: t("vault.closed_unexpectedly"), label, unexpected: true };
}
