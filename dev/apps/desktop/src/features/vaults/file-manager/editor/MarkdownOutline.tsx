import { useEffect, useRef, type RefObject } from "react";
import {
  OUTLINE_MAX_ROW_SHARE,
  type MarkdownOutlineEntry,
  type MarkdownOutlineModel,
} from "@upriv/shared";
import { Icon } from "@/components/icons";
import { useTranslation } from "@/i18n";

/** Path-bar button beside Code / Read: shows or hides the heading outline. */
export function MarkdownOutlineToggle({
  open,
  onChange,
}: {
  open: boolean;
  onChange: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  const label = t(
    open ? "modal.file_manager.markdown.outline_hide" : "modal.file_manager.markdown.outline_show",
  );
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={open}
      title={label}
      onClick={() => onChange(!open)}
      className={[
        "flex h-6 w-6 shrink-0 items-center justify-center rounded-full transition-colors",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent",
        open
          ? "bg-surface-container-highest text-on-surface"
          : "text-on-surface-variant hover:bg-surface-container-highest/60 hover:text-on-surface",
      ].join(" ")}
    >
      <Icon name="outline" size={14} />
    </button>
  );
}

/** Width cap for a saved width; the default keeps its own classes. */
export const OUTLINE_MAX_WIDTH = `${OUTLINE_MAX_ROW_SHARE * 100}%`;
/** The default width on most windows (`md:w-[11.5rem]`), where arrow keys start from. */
export const OUTLINE_DEFAULT_WIDTH_PX = 184;

/**
 * Right-hand map of the note's headings, indented by nesting: a long one is cut
 * to the panel's width. A click jumps to the heading, and no click selects text.
 */
export function MarkdownOutlinePanel({
  outline,
  activeIndex = 0,
  onSelect,
  asideRef,
  width,
}: {
  /** Outline of the open note. */
  outline: MarkdownOutlineModel;
  activeIndex?: number;
  onSelect: (index: number, entry: MarkdownOutlineEntry) => void;
  /** The panel's own element: a divider drag sizes it directly. */
  asideRef: RefObject<HTMLElement>;
  /** This note's width; null draws the default. */
  width: number | null;
}) {
  const { t } = useTranslation();
  const entries = outline.entries;
  const navRef = useRef<HTMLElement>(null);

  /* Keep the current heading in view as it changes. */
  useEffect(() => {
    const nav = navRef.current;
    if (!nav || nav.scrollHeight <= nav.clientHeight) return;
    const activeEl = nav.querySelector<HTMLElement>('[aria-current="location"]');
    activeEl?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
  }, [activeIndex]);

  return (
    <aside
      ref={asideRef}
      aria-label={t("modal.file_manager.markdown.outline")}
      style={width === null ? undefined : { width, maxWidth: OUTLINE_MAX_WIDTH }}
      className={[
        "flex min-w-0 shrink-0 select-none flex-col border-l border-outline-variant/40 bg-surface-container-high",
        width === null ? "w-[10.25rem] md:w-[11.5rem] max-w-[40%]" : "",
      ].join(" ")}
    >
      {outline.status === "unparsed" ? (
        <p className="px-3 py-2 text-xs text-on-surface-variant">
          {t("modal.file_manager.markdown.outline_unparsed")}
        </p>
      ) : entries.length === 0 ? (
        <p className="px-3 py-2 text-xs text-on-surface-variant">
          {t("modal.file_manager.markdown.outline_empty")}
        </p>
      ) : (
        <nav ref={navRef} className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden py-1">
          <ul>
            {entries.map((entry, index) => {
              const isActive = activeIndex === index;
              return (
                <li key={`${index}-${entry.offset}`}>
                  <button
                    type="button"
                    title={entry.text}
                    onClick={() => onSelect(index, entry)}
                    aria-current={isActive ? "location" : undefined}
                    style={{ paddingLeft: `${0.75 + entry.level * 0.75}rem` }}
                    className={[
                      "block w-full truncate py-0.5 pr-3 text-left text-xs leading-5 border-l-2 transition-colors",
                      "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent",
                      isActive
                        ? "border-accent bg-accent/10 font-medium text-on-surface hover:bg-accent/15"
                        : [
                            "border-transparent hover:bg-surface-container-highest hover:text-on-surface",
                            entry.level === 0
                              ? "font-medium text-on-surface"
                              : "text-on-surface-variant",
                          ].join(" "),
                    ].join(" ")}
                  >
                    {entry.text || "…"}
                  </button>
                </li>
              );
            })}
          </ul>
        </nav>
      )}
    </aside>
  );
}
