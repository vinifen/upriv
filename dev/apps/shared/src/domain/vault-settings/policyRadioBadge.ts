import type { I18nKey } from "../../i18n/catalog";

/** Visual badge on a `PolicyRadioOption` (kebab in the prop, snake in i18n). */
export type PolicyRadioBadge =
  "recommended" | "less-secure" | "not-recommended" | "insecure" | "default" | "more-secure";

/** Prop value → catalog key. One table so desktop and mobile cannot drift. */
export const POLICY_RADIO_BADGE_I18N = {
  recommended: "modal.vault_settings.badge.recommended",
  "less-secure": "modal.vault_settings.badge.less_secure",
  "not-recommended": "modal.vault_settings.badge.not_recommended",
  insecure: "modal.vault_settings.badge.insecure",
  default: "modal.vault_settings.badge.default",
  "more-secure": "modal.vault_settings.badge.more_secure",
} as const satisfies Record<PolicyRadioBadge, I18nKey>;

/** `PolicyRadioOption` takes one badge or several, shown in this order. */
export function policyRadioBadgeList(
  badge: PolicyRadioBadge | readonly PolicyRadioBadge[] | undefined,
): readonly PolicyRadioBadge[] {
  if (badge === undefined) return [];
  return typeof badge === "string" ? [badge] : badge;
}
