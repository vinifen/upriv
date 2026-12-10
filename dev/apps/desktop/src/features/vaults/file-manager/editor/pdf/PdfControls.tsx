import { useRef, useState } from "react";
import { clampPdfPage, stepPdfZoom, type PdfZoom } from "@upriv/shared";
import { Icon } from "@/components/icons";
import { useTranslation } from "@/i18n";
import { viewerToggleClass, ZoomStepper } from "../ViewerControls";

/**
 * Path-bar controls of a PDF tab: page {page} of {count}, zoom − and +, and
 * Fit width, which a second press turns off back to the zoom it had.
 */
export function PdfControls({
  page,
  pages,
  zoom,
  scale,
  onGoToPage,
  onZoom,
}: {
  page: number;
  pages: number;
  zoom: PdfZoom;
  /** What the zoom shows (1 is 100%). */
  scale: number;
  onGoToPage: (page: number) => void;
  onZoom: (zoom: PdfZoom) => void;
}) {
  const { t } = useTranslation();
  /** The page typed so far; `null` shows the page on screen. */
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft === null) return;
    const typed = Number.parseInt(draft, 10);
    setDraft(null);
    if (Number.isFinite(typed)) onGoToPage(clampPdfPage(typed, pages));
  };
  const fit = zoom === "fit";
  /** The zoom before Fit width, which a second press goes back to. */
  const beforeFit = useRef(typeof zoom === "number" ? zoom : 1);
  if (typeof zoom === "number") beforeFit.current = zoom;
  const toggleFit = () => onZoom(fit ? beforeFit.current : "fit");
  const fitLabel = t("modal.file_manager.pdf.fit_width");

  return (
    <div className="flex shrink-0 items-center gap-1 text-[11px] text-on-surface-variant">
      <input
        type="text"
        inputMode="numeric"
        aria-label={t("modal.file_manager.pdf.page_input")}
        value={draft ?? String(page)}
        onChange={(event) => setDraft(event.target.value.replace(/\D/g, ""))}
        onFocus={(event) => event.target.select()}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") commit();
          else if (event.key === "Escape") setDraft(null);
        }}
        size={Math.max(1, String(pages).length)}
        className="h-5 min-w-[1.5rem] rounded bg-surface-container-highest px-1 text-center tabular-nums text-on-surface outline-none focus:ring-2 focus:ring-accent"
      />
      <span className="whitespace-nowrap tabular-nums">
        {t("modal.file_manager.pdf.page_count", { count: String(pages) })}
      </span>
      <ZoomStepper scale={scale} onStep={(direction) => onZoom(stepPdfZoom(scale, direction))} />
      <button
        type="button"
        aria-label={fitLabel}
        aria-pressed={fit}
        title={fitLabel}
        onClick={toggleFit}
        className={viewerToggleClass(fit)}
      >
        <Icon name="fit-width" size={14} />
      </button>
    </div>
  );
}
