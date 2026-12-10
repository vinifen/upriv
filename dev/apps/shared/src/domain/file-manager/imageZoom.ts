import { clampZoom, stepZoom } from "./zoom";

/**
 * An image tab's zoom: the whole image fitted to the view, or a scale. 1 is one
 * image pixel per CSS pixel on desktop, and one decoded pixel per screen pixel
 * on the phone. It lives only while the tab shows: each image opens fitted.
 */
export type ImageZoom = "fit" | number;

export const IMAGE_ZOOM_MAX = 8;

/** The scales zoom − and + step through; Fit sits below them at its own scale. */
export const IMAGE_ZOOM_STEPS: readonly number[] = [0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4, 6, 8];

export interface ImageSize {
  readonly width: number;
  readonly height: number;
}

/**
 * The scale that shows the whole image in the view. Fit never enlarges: an
 * image smaller than the view shows at 1. A size not known yet reads as 1.
 */
export function imageFitScale(natural: ImageSize, view: ImageSize): number {
  if (!(natural.width > 0 && natural.height > 0 && view.width > 0 && view.height > 0)) return 1;
  return Math.min(1, view.width / natural.width, view.height / natural.height);
}

/** The scale `zoom` shows the image at. */
export function imageScale(zoom: ImageZoom, fitScale: number): number {
  return zoom === "fit" ? fitScale : zoom;
}

/**
 * `scale` as a zoom: Fit at or below the fit scale, so an image never zooms out
 * past fitted, and at most {@link IMAGE_ZOOM_MAX}.
 */
export function clampImageZoom(scale: number, fitScale: number): ImageZoom {
  if (!Number.isFinite(scale)) return "fit";
  const kept = clampZoom(scale, fitScale, IMAGE_ZOOM_MAX);
  return kept <= fitScale ? "fit" : kept;
}

/**
 * The zoom after `zoom` toward larger (`1`) or smaller (`-1`) through
 * {@link IMAGE_ZOOM_STEPS}, with Fit as the smallest step: a step down to or
 * below it is Fit, and the largest step stays where it is.
 */
export function stepImageZoom(zoom: ImageZoom, direction: 1 | -1, fitScale: number): ImageZoom {
  const steps = [fitScale, ...IMAGE_ZOOM_STEPS.filter((step) => step > fitScale)];
  return clampImageZoom(stepZoom(imageScale(zoom, fitScale), direction, steps), fitScale);
}

/**
 * Where a double click or a double tap goes from Fit: one image pixel per
 * pixel, or twice that when Fit already shows the image so.
 */
export function imageCloseUpScale(fitScale: number): number {
  return fitScale < 1 ? 1 : 2;
}

/** Where the image starts along one axis of the view: centered while smaller, at the start while larger. */
export function imageStart(view: number, scaled: number): number {
  return Math.max(0, (view - scaled) / 2);
}

/** One axis of a view that scrolls over an image laid out by {@link imageStart}. */
export interface ImageScrollAxis {
  /** How far the view is scrolled. */
  readonly scroll: number;
  /** The point to keep in place, from the view's start. */
  readonly pointer: number;
  /** The view's length. */
  readonly view: number;
  /** The image's length at scale 1. */
  readonly natural: number;
}

/**
 * Where the view scrolls to along one axis when the image's scale goes from
 * `from` to `to`, so the image point under `pointer` stays under it, within the
 * scroll the image at `to` allows.
 */
export function anchoredImageScroll(axis: ImageScrollAxis, from: number, to: number): number {
  const { scroll, pointer, view, natural } = axis;
  const point = (scroll + pointer - imageStart(view, natural * from)) / from;
  const next = point * to + imageStart(view, natural * to) - pointer;
  return Math.min(Math.max(0, natural * to - view), Math.max(0, next));
}

/**
 * How far the image's center may sit from the view's center along one axis:
 * not at all while the image is no larger than the view, so it stays centered;
 * while larger, only as far as keeps both of its edges outside the view.
 */
function clampImagePan(offset: number, scaledSize: number, viewSize: number): number {
  const room = (scaledSize - viewSize) / 2;
  if (!(room > 0)) return 0;
  return Math.min(room, Math.max(-room, offset));
}

/** A point in a view, from the view's center. */
export interface ViewPoint {
  readonly x: number;
  readonly y: number;
}

/**
 * Where an image sits in a view that moves it by transform (the phone): its
 * scale, and how far its center sits from the view's center.
 */
export interface ImagePlacement {
  readonly scale: number;
  readonly x: number;
  readonly y: number;
}

/**
 * `placement` moved to `scale` with the image point that sat at `from` now
 * under `to`, within the pan the image at that scale allows: a pinch whose
 * fingers went from `from` to `to`, a drag at one scale, or a zoom around one
 * point when both are the same.
 */
export function placeImage(
  placement: ImagePlacement,
  scale: number,
  from: ViewPoint,
  to: ViewPoint,
  natural: ImageSize,
  view: ImageSize,
): ImagePlacement {
  const ratio = scale / placement.scale;
  return {
    scale,
    x: clampImagePan(to.x - (from.x - placement.x) * ratio, natural.width * scale, view.width),
    y: clampImagePan(to.y - (from.y - placement.y) * ratio, natural.height * scale, view.height),
  };
}
