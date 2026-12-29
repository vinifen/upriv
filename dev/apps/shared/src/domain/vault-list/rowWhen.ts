import type { InfoTranslate } from "../info/types";
import { vaultLastAccessedLabel } from "./lastAccessed";
import type { VaultListItem } from "./types";

export interface VaultRowWhen {
  /** The text beside the row's status. */
  text: string;
  /** The same for a narrow row. */
  short: string;
  /** The whole of it, for a tooltip or a screen reader. */
  label: string;
  /** Upriv did not lock the vault the last time, which the text says in the date's place. */
  unexpected: boolean;
}

/** What a vault's row says beside its status: when it was last open, or that it closed unexpectedly. */
export function vaultRowWhen(
  vault: Pick<VaultListItem, "session" | "uncleanClose" | "lastAccessedAt" | "lastAccessedWhen">,
  locale: string,
  t: InfoTranslate,
): VaultRowWhen {
  const short = vaultLastAccessedLabel(vault, locale);
  const text = t("vault.last_accessed", { when: short });
  if (vault.session !== null || vault.uncleanClose !== true) {
    return { text, short, label: text, unexpected: false };
  }
  const closed = t("vault.closed_unexpectedly");
  const label = `${t("unlock.unclean_close")} ${text}`;
  return { text: closed, short: closed, label, unexpected: true };
}
