import { useTranslation, type I18nKey } from "@/i18n";
import { vaultToneRuns, type VaultStatusTone } from "@upriv/shared";
import { vaultToneBadgeClass } from "@/theme";

interface VaultStatusBadgeProps {
  tone: VaultStatusTone;
  /** The row's status words (`VaultRowPresentation.labelKey`). */
  labelKey: I18nKey;
}

export function VaultStatusBadge({ tone, labelKey }: VaultStatusBadgeProps) {
  const { t } = useTranslation();

  return (
    <span
      className={[
        "inline-flex shrink-0 rounded px-2 py-0.5 font-mono text-[11px] font-medium uppercase tracking-wide",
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
