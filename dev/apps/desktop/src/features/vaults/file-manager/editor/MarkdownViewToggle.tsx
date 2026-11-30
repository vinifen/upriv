import type { MarkdownViewMode } from "@upriv/shared";
import { Icon, type IconName } from "@/components/icons";
import { useTranslation } from "@/i18n";

interface MarkdownViewToggleProps {
  mode: MarkdownViewMode;
  onChange: (mode: MarkdownViewMode) => void;
}

const SIDES: readonly { mode: MarkdownViewMode; icon: IconName }[] = [
  { mode: "source", icon: "code" },
  { mode: "preview", icon: "eye" },
];

/**
 * One switch holding both views, Code and Read, with the view in use filled.
 * A click anywhere on it goes to the other view.
 */
export function MarkdownViewToggle({ mode, onChange }: MarkdownViewToggleProps) {
  const { t } = useTranslation();
  const reading = mode === "preview";
  const label = t("modal.file_manager.markdown.preview");
  return (
    <button
      type="button"
      role="switch"
      aria-checked={reading}
      aria-label={label}
      title={t(
        reading ? "modal.file_manager.markdown.preview" : "modal.file_manager.markdown.source",
      )}
      onClick={() => onChange(reading ? "source" : "preview")}
      className={[
        "flex h-6 shrink-0 items-center rounded-full bg-surface-container-highest/40 transition-colors",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent",
      ].join(" ")}
    >
      {SIDES.map((side) => (
        <span
          key={side.mode}
          aria-hidden
          className={[
            "flex h-6 w-6 items-center justify-center rounded-full transition-colors",
            side.mode === mode
              ? "bg-surface-container-highest text-on-surface"
              : "text-on-surface-variant/60",
          ].join(" ")}
        >
          <Icon name={side.icon} size={14} />
        </span>
      ))}
    </button>
  );
}
