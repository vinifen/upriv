import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  anchoredImageScroll,
  clampImageZoom,
  IMAGE_ZOOM_MAX,
  imageCloseUpScale,
  imageFitScale,
  imageScale,
  imageStart,
  stepImageZoom,
  wheelZoomFactor,
  type ImageSize,
  type ImageZoom,
} from "@upriv/shared";
import { useTranslation } from "@/i18n";
import { EditorPathBar } from "../EditorPathBar";
import { useElementFullscreen } from "../useElementFullscreen";
import { ImageControls } from "./ImageControls";

/** Room kept around an image shown whole. */
const FIT_INSET_PX = 16;

/**
 * The size of an image that gives none of its own (an SVG with only a
 * `viewBox`): the CSS default object size, drawn inside it with `contain`.
 */
const DEFAULT_OBJECT_SIZE: ImageSize = { width: 300, height: 150 };

interface Point {
  x: number;
  y: number;
}

interface ScrollOffset {
  left: number;
  top: number;
}

interface PanStart extends ScrollOffset {
  pointerId: number;
  x: number;
  y: number;
}

/** Where `clientX`/`clientY` falls in the area's visible box; `null` on its scrollbars. */
function pointInView(area: HTMLElement, clientX: number, clientY: number): Point | null {
  const rect = area.getBoundingClientRect();
  const x = clientX - rect.left - area.clientLeft;
  const y = clientY - rect.top - area.clientTop;
  if (x < 0 || y < 0 || x > area.clientWidth || y > area.clientHeight) return null;
  return { x, y };
}

/**
 * An image tab: the path bar with zoom, Fit, and full screen, and the image.
 * It opens whole (Fit), never above 100%. Zoomed, it scrolls: a drag moves
 * it, and Ctrl/⌘ + wheel zooms around the pointer, as do the buttons around
 * the middle. A double-click goes from Fit to a close-up at the pointer and
 * back. Full screen takes the image with its controls, and ends when its file
 * manager is hidden. A view that grows past the zoom (full screen, a wider
 * window) shows the image whole again, at Fit.
 */
export function ImageViewer({
  vaultName,
  path,
  src,
  name,
  active,
}: {
  vaultName: string;
  path: string;
  /** The image as a `data:` URL, decoded in RAM. */
  src: string;
  name: string;
  /** Its file manager is the one on screen. */
  active: boolean;
}) {
  const { t } = useTranslation();
  const frameRef = useRef<HTMLDivElement>(null);
  const areaRef = useRef<HTMLDivElement>(null);
  const [natural, setNatural] = useState<ImageSize | null>(null);
  const [view, setView] = useState<ImageSize>({ width: 0, height: 0 });
  const [zoom, setZoom] = useState<ImageZoom>("fit");
  const [panning, setPanning] = useState(false);
  const { fullscreen, toggle: toggleFullscreen } = useElementFullscreen(frameRef, active);
  /** The zoom asked for last: steps that come before it renders build on it. */
  const askedZoom = useRef<ImageZoom>("fit");
  /** Where the area scrolls once the zoom asked for renders. */
  const pendingScroll = useRef<ScrollOffset | null>(null);
  /** The wheel's scale before rounding, so small steps add up. */
  const wheelScale = useRef<{ zoom: ImageZoom; scale: number } | null>(null);
  const pan = useRef<PanStart | null>(null);

  const fitScale = natural
    ? imageFitScale(natural, {
        width: view.width - 2 * FIT_INSET_PX,
        height: view.height - 2 * FIT_INSET_PX,
      })
    : 1;
  const scale = imageScale(zoom, fitScale);
  const scaled = natural
    ? { width: Math.ceil(natural.width * scale), height: Math.ceil(natural.height * scale) }
    : null;
  const overflows = scaled !== null && (scaled.width > view.width || scaled.height > view.height);
  const latest = useRef({ natural, view, fitScale });
  latest.current = { natural, view, fitScale };
  /** The area has room for an image: a hidden or unmeasured one decides no zoom. */
  const measured = view.width > 2 * FIT_INSET_PX && view.height > 2 * FIT_INSET_PX;

  // A view that grows lifts Fit to or past a zoom: the image is whole again, at Fit.
  useLayoutEffect(() => {
    if (!measured || zoom === "fit" || zoom > fitScale) return;
    askedZoom.current = "fit";
    wheelScale.current = null;
    pendingScroll.current = null;
    setZoom("fit");
  }, [fitScale, measured, zoom]);

  useLayoutEffect(() => {
    const area = areaRef.current;
    if (!area) return;
    const measure = () =>
      setView((current) =>
        current.width === area.clientWidth && current.height === area.clientHeight
          ? current
          : { width: area.clientWidth, height: area.clientHeight },
      );
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(area);
    return () => observer.disconnect();
  }, []);

  /** Zoom to `next`, keeping the point at `anchor` (the middle by default) where it is. */
  const zoomTo = useCallback((next: ImageZoom, anchor?: Point) => {
    const area = areaRef.current;
    const { natural: size, view: box, fitScale: fit } = latest.current;
    if (!area || !size || next === askedZoom.current) return;
    const from = imageScale(askedZoom.current, fit);
    const to = imageScale(next, fit);
    const scroll = pendingScroll.current ?? { left: area.scrollLeft, top: area.scrollTop };
    const point = anchor ?? { x: box.width / 2, y: box.height / 2 };
    pendingScroll.current = {
      left: anchoredImageScroll(
        { scroll: scroll.left, pointer: point.x, view: box.width, natural: size.width },
        from,
        to,
      ),
      top: anchoredImageScroll(
        { scroll: scroll.top, pointer: point.y, view: box.height, natural: size.height },
        from,
        to,
      ),
    };
    askedZoom.current = next;
    setZoom(next);
  }, []);

  useLayoutEffect(() => {
    const area = areaRef.current;
    const scroll = pendingScroll.current;
    if (!area || !scroll) return;
    pendingScroll.current = null;
    area.scrollLeft = scroll.left;
    area.scrollTop = scroll.top;
  });

  useEffect(() => {
    const area = areaRef.current;
    if (!area) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      const fit = latest.current.fitScale;
      const asked = askedZoom.current;
      const base =
        wheelScale.current?.zoom === asked ? wheelScale.current.scale : imageScale(asked, fit);
      const factor = wheelZoomFactor(event.deltaY, event.deltaMode === WheelEvent.DOM_DELTA_LINE);
      const next = Math.min(IMAGE_ZOOM_MAX, Math.max(fit, base * factor));
      zoomTo(
        clampImageZoom(next, fit),
        pointInView(area, event.clientX, event.clientY) ?? undefined,
      );
      wheelScale.current = { zoom: askedZoom.current, scale: next };
    };
    area.addEventListener("wheel", onWheel, { passive: false });
    return () => area.removeEventListener("wheel", onWheel);
  }, [zoomTo]);

  const startPan = (event: ReactPointerEvent<HTMLDivElement>) => {
    const area = event.currentTarget;
    if (event.button !== 0 || !overflows || !pointInView(area, event.clientX, event.clientY)) {
      return;
    }
    area.setPointerCapture(event.pointerId);
    pan.current = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      left: area.scrollLeft,
      top: area.scrollTop,
    };
    setPanning(true);
  };
  const movePan = (event: ReactPointerEvent<HTMLDivElement>) => {
    const start = pan.current;
    if (!start || start.pointerId !== event.pointerId) return;
    const area = event.currentTarget;
    area.scrollLeft = start.left - (event.clientX - start.x);
    area.scrollTop = start.top - (event.clientY - start.y);
  };
  const endPan = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (pan.current?.pointerId !== event.pointerId) return;
    pan.current = null;
    setPanning(false);
  };

  const label = t("modal.file_manager.viewer.image_label", { name });

  return (
    <div ref={frameRef} className="flex min-h-0 flex-1 flex-col bg-surface-container-high">
      <EditorPathBar vaultName={vaultName} path={path}>
        {natural ? (
          <ImageControls
            zoom={zoom}
            scale={scale}
            fullscreen={fullscreen}
            onStep={(direction) =>
              zoomTo(stepImageZoom(askedZoom.current, direction, latest.current.fitScale))
            }
            onZoom={(next) =>
              zoomTo(next === "fit" ? next : clampImageZoom(next, latest.current.fitScale))
            }
            onFullscreen={toggleFullscreen}
          />
        ) : null}
      </EditorPathBar>
      <div
        ref={areaRef}
        role="region"
        aria-label={label}
        tabIndex={0}
        className={[
          "relative min-h-0 flex-1 select-none overflow-auto outline-none",
          "focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent",
          overflows ? (panning ? "cursor-grabbing" : "cursor-grab") : "",
        ].join(" ")}
        onPointerDown={startPan}
        onPointerMove={movePan}
        onPointerUp={endPan}
        onPointerCancel={endPan}
        onLostPointerCapture={endPan}
        onDoubleClick={(event) => {
          const point = pointInView(event.currentTarget, event.clientX, event.clientY);
          if (!point) return;
          const fit = latest.current.fitScale;
          zoomTo(
            askedZoom.current === "fit" ? clampImageZoom(imageCloseUpScale(fit), fit) : "fit",
            point,
          );
        }}
      >
        <div
          className="relative"
          style={{
            width: Math.max(view.width, scaled?.width ?? 0),
            height: Math.max(view.height, scaled?.height ?? 0),
          }}
        >
          <img
            src={src}
            alt={label}
            draggable={false}
            onLoad={(event) => {
              const { naturalWidth: width, naturalHeight: height } = event.currentTarget;
              setNatural(width > 0 && height > 0 ? { width, height } : DEFAULT_OBJECT_SIZE);
            }}
            className="absolute max-w-none object-contain"
            style={
              scaled
                ? {
                    left: imageStart(view.width, scaled.width),
                    top: imageStart(view.height, scaled.height),
                    width: scaled.width,
                    height: scaled.height,
                  }
                : { width: 0, height: 0, visibility: "hidden" }
            }
            data-filename={name}
          />
        </div>
      </div>
    </div>
  );
}
