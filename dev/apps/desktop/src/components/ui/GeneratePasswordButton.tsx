import { Icon } from "@/components/icons/Icon";
import { useTranslation } from "@/i18n";

export interface GeneratePasswordButtonProps {
  disabled?: boolean;
  busy?: boolean;
  onClick: () => void;
}

/**
 * Compact action placed on the label row of new-password fields so it stays
 * distinct from the Show/Hide and Copy buttons inside `PasswordInput`.
 */
export function GeneratePasswordButton({
  disabled = false,
  busy = false,
  onClick,
}: GeneratePasswordButtonProps) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      disabled={disabled || busy}
      aria-label={t("action.generate_password_label")}
      onClick={onClick}
      className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-0.5 text-xs font-medium text-accent transition-colors hover:bg-surface-container-highest focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:cursor-not-allowed disabled:opacity-50"
    >
      <Icon name="refresh" size={14} />
      <span>{t("action.generate_password")}</span>
    </button>
  );
}
