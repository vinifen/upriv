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

/** What a vault's row says beside its status: the date it was last open, with no words, or that it closed unexpectedly. */
export function vaultRowWhen(
  vault: Pick<VaultListItem, "session" | "uncleanClose" | "lastAccessedAt" | "lastAccessedWhen">,
  locale: string,
  t: InfoTranslate,
): VaultRowWhen {
  const text = vaultLastAccessedLabel(vault, locale);
  const accessed = t("vault.last_accessed", { when: text });
  if (vault.session !== null || vault.uncleanClose !== true) {
    return { text, label: accessed, unexpected: false };
  }
  const label = `${t("unlock.unclean_close")} ${accessed}`;
  return { text: t("vault.closed_unexpectedly"), label, unexpected: true };
}
