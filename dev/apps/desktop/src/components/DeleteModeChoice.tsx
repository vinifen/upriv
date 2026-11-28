import { useId } from "react";
import { DELETE_MODE_I18N, DELETE_MODES, type DeleteMode } from "@upriv/shared";
import { PolicyRadioOption } from "@/components/settings";
import { useTranslation } from "@/i18n";

interface DeleteModeChoiceProps {
  value: DeleteMode;
  onChange: (mode: DeleteMode) => void;
  disabled?: boolean;
}

/**
 * How a delete removes its files, for a vault and for backups alike: the
 * three modes, the recommended one first, and the note on drives that keep
 * old copies. No mode needs another step, so choosing one opens nothing.
 */
export function DeleteModeChoice({ value, onChange, disabled = false }: DeleteModeChoiceProps) {
  const { t } = useTranslation();
  const groupName = useId();
  const headingId = useId();
  return (
    <div className="space-y-2">
      <h3 id={headingId} className="text-sm font-medium text-on-surface">
        {t("modal.delete_mode.heading")}
      </h3>
      <div role="radiogroup" aria-labelledby={headingId} className="grid gap-2">
        {DELETE_MODES.map((mode) => (
          <PolicyRadioOption
            key={mode}
            groupName={groupName}
            value={mode}
            checked={value === mode}
            title={t(DELETE_MODE_I18N[mode].title)}
            description={t(DELETE_MODE_I18N[mode].description)}
            badge={mode === "keys" ? "recommended" : undefined}
            disabled={disabled}
            onSelect={() => onChange(mode)}
          />
        ))}
      </div>
      <p className="text-xs leading-relaxed text-on-surface-variant">
        {t("modal.delete_mode.note")}
      </p>
    </div>
  );
}
