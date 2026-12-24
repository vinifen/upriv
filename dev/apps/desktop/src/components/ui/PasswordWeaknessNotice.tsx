import { PASSWORD_WEAKNESS_I18N_KEYS, type PasswordWeakness } from "@upriv/shared";
import { useTranslation } from "@/i18n";

interface PasswordWeaknessNoticeProps {
  /** `null` when nothing is wrong: the line goes away. */
  weakness: PasswordWeakness | null;
  /** Lets the password field point at the notice (`aria-describedby`). */
  id?: string;
}

/**
 * What is wrong with a password, under a new one or in the option that reuses
 * one. It never blocks.
 */
export function PasswordWeaknessNotice({ weakness, id }: PasswordWeaknessNoticeProps) {
  const { t } = useTranslation();
  return (
    <p id={id} aria-live="polite" className="text-xs text-on-error-container empty:hidden">
      {weakness ? t(PASSWORD_WEAKNESS_I18N_KEYS[weakness]) : null}
    </p>
  );
}
