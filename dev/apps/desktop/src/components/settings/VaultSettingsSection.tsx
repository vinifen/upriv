import { useId, useState, type ReactNode } from "react";
import { Collapse } from "@/components/ui/Collapse";
import { DisclosureChevron } from "@/components/ui/DisclosureChevron";

interface VaultSettingsSectionProps {
  title: string;
  titleBadge?: ReactNode;
  /** The section's choice in a few words, on the header, so it shows while the section is closed. */
  summary?: { text: string; tone: "neutral" | "error" } | null;
  defaultOpen?: boolean;
  /** When set, expansion is controlled by the parent (e.g. help search). */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** End of the header, outside the expand button, so its controls never toggle the section. */
  aside?: ReactNode;
  /** Inside a radio card: an outline on the card's own color. */
  nested?: boolean;
  children: ReactNode;
}

export function VaultSettingsSection({
  title,
  titleBadge,
  summary = null,
  defaultOpen = false,
  open: openProp,
  onOpenChange,
  aside,
  nested = false,
  children,
}: VaultSettingsSectionProps) {
  const [internalOpen, setInternalOpen] = useState(defaultOpen);
  const isControlled = openProp !== undefined;
  const open = isControlled ? openProp : internalOpen;
  const panelId = useId();
  const triggerId = useId();

  const toggle = () => {
    const next = !open;
    if (!isControlled) setInternalOpen(next);
    onOpenChange?.(next);
  };

  return (
    <section
      className={[
        nested
          ? "rounded-xl border border-outline-variant"
          : "settings-section rounded-xl bg-surface-container transition-colors",
        nested || open ? "" : "hover:bg-surface-container-high/80",
      ].join(" ")}
    >
      <div className="flex items-center">
        <button
          id={triggerId}
          type="button"
          aria-expanded={open}
          aria-controls={panelId}
          onClick={toggle}
          className={[
            "flex min-w-0 flex-1 items-center gap-2.5 px-3 py-3 text-left sm:gap-3",
            nested ? "" : "sm:px-4 sm:py-4",
          ].join(" ")}
        >
          <DisclosureChevron open={open} className="text-on-surface-variant" />
          <span className="font-mono text-xs font-medium uppercase tracking-wide text-on-surface">
            {title}
          </span>
          {titleBadge}
          {summary ? (
            <span
              className={[
                "ml-auto min-w-0 truncate pl-2 text-right text-xs",
                summary.tone === "error" ? "text-on-error-container" : "text-on-surface-variant",
              ].join(" ")}
            >
              {summary.text}
            </span>
          ) : null}
        </button>
        {aside ? (
          <div className="flex shrink-0 items-center gap-2 pr-3 sm:pr-4">{aside}</div>
        ) : null}
      </div>
      <Collapse open={open}>
        <div
          id={panelId}
          role="region"
          aria-labelledby={triggerId}
          className={nested ? "px-3 pb-3" : "px-3 pb-3 sm:px-4 sm:pb-4"}
        >
          {children}
        </div>
      </Collapse>
    </section>
  );
}
