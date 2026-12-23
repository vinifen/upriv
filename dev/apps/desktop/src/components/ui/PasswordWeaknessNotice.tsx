import { PASSWORD_WEAKNESS_I18N_KEYS, type PasswordWeakness } from "@upriv/shared";
import { useTranslation } from "@/i18n";

interface PasswordWeaknessNoticeProps {
  /** Empty when nothing is wrong: the lines go away. */
  weaknesses: readonly PasswordWeakness[];
  /** Lets the password field point at the notice (`aria-describedby`). */
  id?: string;
}

/**
 * Under a new password, one line for each thing wrong with it or easy to get
 * wrong. It never blocks.
 */
export function PasswordWeaknessNotice({ weaknesses, id }: PasswordWeaknessNoticeProps) {
  const { t } = useTranslation();
  return (
    <div id={id} aria-live="polite" className="space-y-1 empty:hidden">
      {weaknesses.map((weakness) => (
        <p key={weakness} className="text-xs text-on-error-container">
          {t(PASSWORD_WEAKNESS_I18N_KEYS[weakness])}
        </p>
      ))}
    </div>
  );
}
