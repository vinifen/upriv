import { useTranslation, type I18nKey } from "@/i18n";
import { vaultToneRuns, type VaultStatusTone } from "@upriv/shared";
import { vaultToneBadgeClass } from "@/theme";

interface VaultStatusBadgeProps {
  tone: VaultStatusTone;
  /** The row's status words (`VaultRowPresentation.labelKey`). */
  labelKey: I18nKey;
  /** In a narrow row: smaller, so the date fits beside it. */
  narrow?: boolean;
}

export function VaultStatusBadge({ tone, labelKey, narrow = false }: VaultStatusBadgeProps) {
  const { t } = useTranslation();

  return (
    <span
      className={[
        "inline-flex shrink-0 rounded py-0.5 font-mono font-medium uppercase tracking-wide",
        narrow ? "px-1.5 text-[9px]" : "px-2 text-[11px]",
        vaultToneBadgeClass[tone],
      ].join(" ")}
    >
      {vaultToneRuns(tone) ? (
        <span className="mr-1 h-1.5 w-1.5 self-center rounded-full bg-current motion-safe:animate-pulse" />
      ) : null}
      {t(labelKey)}
    </span>
  );
}
