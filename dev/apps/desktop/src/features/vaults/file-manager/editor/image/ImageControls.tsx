import { useRef } from "react";
import type { ImageZoom } from "@upriv/shared";
import { Icon } from "@/components/icons";
import { useTranslation } from "@/i18n";
import { FullscreenButton, viewerToggleClass, ZoomStepper } from "../ViewerControls";

/**
 * Path-bar controls of an image tab: zoom − and +, Fit, which a second press
 * turns off back to the zoom it had, and full screen.
 */
export function ImageControls({
  zoom,
  scale,
  fullscreen,
  onStep,
  onZoom,
  onFullscreen,
}: {
  zoom: ImageZoom;
  /** What the zoom shows (1 is 100%). */
  scale: number;
  fullscreen: boolean;
  onStep: (direction: 1 | -1) => void;
  onZoom: (zoom: ImageZoom) => void;
  onFullscreen: () => void;
}) {
  const { t } = useTranslation();
  const fit = zoom === "fit";
  /** The zoom before Fit, which a second press goes back to. */
  const beforeFit = useRef<number | null>(null);
  if (typeof zoom === "number") beforeFit.current = zoom;
  const toggleFit = () => {
    if (!fit) onZoom("fit");
    else if (beforeFit.current !== null) onZoom(beforeFit.current);
  };
  const fitLabel = t("modal.file_manager.image.fit");

  return (
    <div className="flex shrink-0 items-center gap-1 text-[11px] text-on-surface-variant">
      <ZoomStepper scale={scale} onStep={onStep} />
      <button
        type="button"
        aria-label={fitLabel}
        aria-pressed={fit}
        title={fitLabel}
        onClick={toggleFit}
        className={viewerToggleClass(fit)}
      >
        <Icon name="image" size={14} />
      </button>
      <FullscreenButton fullscreen={fullscreen} onToggle={onFullscreen} />
    </div>
  );
}
