import { Icon } from "@/components/icons";
import { useTranslation } from "@/i18n";

/** A round button of a viewer's controls in the path bar. */
const viewerButtonClass = [
  "flex h-6 w-6 shrink-0 items-center justify-center rounded-full transition-colors",
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent",
  "text-on-surface-variant hover:bg-surface-container-highest/60 hover:text-on-surface",
].join(" ");

/** A viewer button that stays pressed while its mode is on. */
export function viewerToggleClass(pressed: boolean): string {
  return pressed
    ? `${viewerButtonClass} bg-surface-container-highest text-on-surface`
    : viewerButtonClass;
}

/** Zoom − and +, with the percent the viewer shows between them (1 is 100%). */
export function ZoomStepper({
  scale,
  onStep,
}: {
  scale: number;
  onStep: (direction: 1 | -1) => void;
}) {
  const { t } = useTranslation();
  const zoomOut = t("modal.file_manager.zoom.out");
  const zoomIn = t("modal.file_manager.zoom.in");
  return (
    <>
      <button
        type="button"
        aria-label={zoomOut}
        title={zoomOut}
        onClick={() => onStep(-1)}
        className={viewerButtonClass}
      >
        <Icon name="minus" size={14} />
      </button>
      <span className="w-10 text-center tabular-nums" aria-live="polite">
        {t("modal.file_manager.zoom.value", { percent: String(Math.round(scale * 100)) })}
      </span>
      <button
        type="button"
        aria-label={zoomIn}
        title={zoomIn}
        onClick={() => onStep(1)}
        className={viewerButtonClass}
      >
        <Icon name="add" size={14} />
      </button>
    </>
  );
}

/** Full screen, or back from it. */
export function FullscreenButton({
  fullscreen,
  onToggle,
}: {
  fullscreen: boolean;
  onToggle: () => void;
}) {
  const { t } = useTranslation();
  const label = t(
    fullscreen
      ? "modal.file_manager.viewer.fullscreen_exit"
      : "modal.file_manager.viewer.fullscreen",
  );
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onToggle}
      className={viewerButtonClass}
    >
      <Icon name={fullscreen ? "minimize" : "maximize"} size={14} />
    </button>
  );
}
