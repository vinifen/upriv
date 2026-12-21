import {
  GlobalWorkerOptions,
  PDFDataRangeTransport,
  PasswordResponses,
  PixelsPerInch,
  TextLayer,
  VerbosityLevel,
  getDocument,
  type PDFDocumentLoadingTask,
  type PDFDocumentProxy,
  type PDFPageProxy,
  type PageViewport,
  type RenderTask,
} from "pdfjs-dist/legacy/build/pdf.mjs";
import { markdownLinkHref } from "../domain/file-manager/markdownLink";
import { PDF_RANGE_BYTES, readCoveringRange } from "../domain/file-manager/pdfRanges";
import { clampPdfPage, clampPdfZoom, type PdfZoom } from "../domain/file-manager/pdfView";
import { wheelZoomFactor } from "../domain/file-manager/zoom";
import "./pdfViewer.css";

/**
 * Where pdf.js's worker, CMaps, and standard fonts are served: `pdfjs/` beside
 * the page (`vite/pdfjsAssets.mjs` serves and emits them there).
 */
const PDFJS_ASSETS_DIR = "pdfjs/";
/** Pixels one page's canvas holds at most; a page drawn larger is stretched from this. */
const MAX_CANVAS_PIXELS = 2 ** 24;
/** Pages within one view's height of the view are drawn. */
const DRAW_MARGIN = "100% 0px";
/** Pages farther than three views' height let go of what was drawn. */
const KEEP_MARGIN = "300% 0px";
/** Space around the pages, in CSS px (`.upriv-pdf-pages` in `pdfViewer.css`). */
const PAGES_PADDING_PX = 16;

/** Why the viewer stopped: a read of the file failed, or pdf.js cannot read it as a PDF. */
export type PdfViewerFailure = { kind: "read"; error: unknown } | { kind: "invalid" };

export interface PdfViewerOptions {
  /** The element the viewer fills; it is left empty when the viewer is destroyed. */
  container: HTMLElement;
  /** The file's size in bytes. */
  size: number;
  /** Up to `length` bytes of the file from `offset`. */
  readRange: (offset: number, length: number) => Promise<Uint8Array>;
  /** The page to show first (1-based) and the zoom. */
  page: number;
  zoom: PdfZoom;
  /** The label of page `page` for assistive technology. */
  pageLabel: (page: number) => string;
  onDocument: (pages: number) => void;
  /** The page the view shows most of changed. */
  onPage: (page: number) => void;
  /** The zoom changed, here or by {@link PdfViewer.setZoom}; `scale` is what it shows (1 is 100%). */
  onZoom: (zoom: PdfZoom, scale: number) => void;
  /** The PDF asks for its own password; `wrong` when the last one did not open it. */
  onPassword: (wrong: boolean) => void;
  onFailed: (failure: PdfViewerFailure) => void;
  /** A link of the PDF to a web page or an email address was chosen; `url` passed `markdownLinkHref`. */
  onLink?: (url: string) => void;
}

/** What the viewer reads of a link annotation (pdf.js types annotations as `any`). */
interface PdfLinkAnnotation {
  subtype?: unknown;
  rect?: unknown;
  url?: unknown;
  dest?: unknown;
}

export interface PdfViewer {
  goToPage(page: number): void;
  setZoom(zoom: PdfZoom): void;
  /** Answers {@link PdfViewerOptions.onPassword}. pdf.js keeps it in RAM for this document only. */
  submitPassword(password: string): void;
  destroy(): void;
}

/** A point of a page that stays under the same place of the view across a zoom. */
interface Anchor {
  slot: PageSlot;
  /** Where on the page, as a share of its width and height. */
  fx: number;
  fy: number;
  /** Where in the view, in CSS px from its top left. */
  x: number;
  y: number;
}

interface PageSlot {
  /** 1-based. */
  readonly number: number;
  readonly div: HTMLDivElement;
  /** The page's size at scale 1, the first page's until this page is read. */
  width: number;
  height: number;
  userUnit: number;
  sized: boolean;
  proxy: PDFPageProxy | null;
  canvas: HTMLCanvasElement | null;
  /** The scale `canvas` holds; another means it is drawn again. */
  drawnScale: number;
  render: RenderTask | null;
  textDiv: HTMLDivElement | null;
  text: TextLayer | null;
  linkDiv: HTMLDivElement | null;
  near: boolean;
  kept: boolean;
  busy: boolean;
}

function assetUrl(path: string): string {
  return new URL(`${PDFJS_ASSETS_DIR}${path}`, document.baseURI).href;
}

/** The canvas pixels per CSS pixel for a page of this size. */
function outputRatio(width: number, height: number): number {
  const ratio = window.devicePixelRatio || 1;
  const fit = Math.sqrt(MAX_CANVAS_PIXELS / Math.max(1, width * height));
  return Math.min(ratio, fit);
}

function releaseCanvas(canvas: HTMLCanvasElement): void {
  // A canvas of no size gives its memory back at once, not when it is collected.
  canvas.width = 0;
  canvas.height = 0;
  canvas.remove();
}

/** pdf.js answers each range request from this file's reads, or the viewer fails. */
class VaultRangeTransport extends PDFDataRangeTransport {
  #aborted = false;

  constructor(
    size: number,
    private readonly read: PdfViewerOptions["readRange"],
    private readonly onReadFailed: (error: unknown) => void,
  ) {
    super(size, null);
  }

  override requestDataRange(begin: number, end: number): void {
    readCoveringRange(this.read, begin, end, this.length).then(
      (chunk) => {
        // readCoveringRange returns a fresh copy. Only PDF.js owns delivered data.
        if (this.#aborted) chunk.fill(0);
        else this.onDataRange(begin, chunk);
      },
      (error: unknown) => {
        if (!this.#aborted) this.onReadFailed(error);
      },
    );
  }

  override abort(): void {
    this.#aborted = true;
  }
}

class PdfViewerCore implements PdfViewer {
  readonly #options: PdfViewerOptions;
  readonly #scroller: HTMLDivElement;
  readonly #pages: HTMLDivElement;
  readonly #task: PDFDocumentLoadingTask;
  #doc: PDFDocumentProxy | null = null;
  #slots: PageSlot[] = [];
  #zoom: PdfZoom;
  /** What the zoom shows (1 is 100%). */
  #scale = 1;
  #page: number;
  #passwordReply: ((password: string) => void) | null = null;
  #ended = false;
  #drawObserver: IntersectionObserver | null = null;
  #keepObserver: IntersectionObserver | null = null;
  readonly #resizeObserver: ResizeObserver;
  #pageFrame = 0;
  #resizeFrame = 0;
  #wheelFrame = 0;
  #wheelFactor = 1;
  #wheelAnchor: Anchor | null = null;
  #pinch: { distance: number; scale: number; anchor: Anchor } | null = null;
  #pinchRatio = 1;

  constructor(options: PdfViewerOptions) {
    this.#options = options;
    this.#zoom = options.zoom === "fit" ? options.zoom : clampPdfZoom(options.zoom);
    this.#page = Math.max(1, options.page);
    this.#scroller = document.createElement("div");
    this.#scroller.className = "upriv-pdf";
    this.#scroller.tabIndex = 0;
    this.#pages = document.createElement("div");
    this.#pages.className = "upriv-pdf-pages";
    this.#scroller.append(this.#pages);
    options.container.append(this.#scroller);

    this.#scroller.addEventListener("scroll", this.#onScroll, { passive: true });
    this.#scroller.addEventListener("wheel", this.#onWheel, { passive: false });
    this.#scroller.addEventListener("touchstart", this.#onTouchStart, { passive: true });
    this.#scroller.addEventListener("touchmove", this.#onTouchMove, { passive: false });
    this.#scroller.addEventListener("touchend", this.#onTouchEnd);
    this.#scroller.addEventListener("touchcancel", this.#onTouchEnd);
    this.#scroller.addEventListener("pointerdown", this.#onPointerDown);
    document.addEventListener("pointerup", this.#onPointerUp);
    this.#resizeObserver = new ResizeObserver(this.#onResize);
    this.#resizeObserver.observe(this.#scroller);

    GlobalWorkerOptions.workerSrc = assetUrl("pdf.worker.min.js");
    const transport = new VaultRangeTransport(options.size, options.readRange, (error) =>
      this.#fail({ kind: "read", error }),
    );
    this.#task = getDocument({
      range: transport,
      rangeChunkSize: PDF_RANGE_BYTES,
      disableAutoFetch: true,
      disableStream: true,
      enableXfa: false,
      useWasm: false,
      cMapUrl: assetUrl("cmaps/"),
      standardFontDataUrl: assetUrl("standard_fonts/"),
      verbosity: VerbosityLevel.ERRORS,
    });
    this.#task.onPassword = (reply: (password: string) => void, reason: number) => {
      if (this.#ended) return;
      this.#passwordReply = reply;
      options.onPassword(reason === PasswordResponses.INCORRECT_PASSWORD);
    };
    this.#task.promise.then(
      (doc) => this.#opened(doc),
      () => this.#fail({ kind: "invalid" }),
    );
  }

  goToPage(page: number): void {
    const slot = this.#slots[clampPdfPage(page, this.#slots.length) - 1];
    if (!slot) {
      this.#page = Math.max(1, Math.round(page));
      return;
    }
    this.#scroller.scrollTop = slot.div.offsetTop - PAGES_PADDING_PX;
    this.#notePage(slot.number);
  }

  setZoom(zoom: PdfZoom): void {
    if (!this.#slots.length) {
      this.#zoom = zoom === "fit" ? zoom : clampPdfZoom(zoom);
      return;
    }
    this.#applyZoom(zoom, this.#anchorAt(this.#scroller.clientWidth / 2, 0));
  }

  submitPassword(password: string): void {
    const reply = this.#passwordReply;
    this.#passwordReply = null;
    reply?.(password);
  }

  destroy(): void {
    if (this.#ended) return;
    this.#ended = true;
    this.#passwordReply = null;
    cancelAnimationFrame(this.#pageFrame);
    cancelAnimationFrame(this.#resizeFrame);
    cancelAnimationFrame(this.#wheelFrame);
    this.#drawObserver?.disconnect();
    this.#keepObserver?.disconnect();
    this.#resizeObserver.disconnect();
    document.removeEventListener("pointerup", this.#onPointerUp);
    for (const slot of this.#slots) this.#release(slot);
    this.#slots = [];
    // Ends the worker, and with it the file's bytes pdf.js holds.
    void this.#task.destroy();
    this.#scroller.remove();
  }

  #fail(failure: PdfViewerFailure): void {
    if (this.#ended) return;
    this.#options.onFailed(failure);
  }

  async #opened(doc: PDFDocumentProxy): Promise<void> {
    if (this.#ended) return;
    let first: PDFPageProxy;
    try {
      first = await doc.getPage(1);
    } catch {
      this.#fail({ kind: "invalid" });
      return;
    }
    if (this.#ended) return;
    this.#doc = doc;
    const base = first.getViewport({ scale: 1 });
    for (let number = 1; number <= doc.numPages; number += 1) {
      const div = document.createElement("div");
      div.className = "upriv-pdf-page";
      div.dataset.page = String(number);
      div.setAttribute("role", "group");
      div.setAttribute("aria-label", this.#options.pageLabel(number));
      this.#slots.push({
        number,
        div,
        width: base.width,
        height: base.height,
        userUnit: base.userUnit,
        sized: number === 1,
        proxy: number === 1 ? first : null,
        canvas: null,
        drawnScale: 0,
        render: null,
        textDiv: null,
        text: null,
        linkDiv: null,
        near: false,
        kept: false,
        busy: false,
      });
    }
    this.#scale = this.#scaleFor(this.#zoom);
    for (const slot of this.#slots) {
      this.#sizeSlot(slot);
      this.#pages.append(slot.div);
    }
    this.#drawObserver = new IntersectionObserver(this.#onNear, {
      root: this.#scroller,
      rootMargin: DRAW_MARGIN,
    });
    this.#keepObserver = new IntersectionObserver(this.#onKept, {
      root: this.#scroller,
      rootMargin: KEEP_MARGIN,
    });
    for (const slot of this.#slots) {
      this.#keepObserver.observe(slot.div);
      this.#drawObserver.observe(slot.div);
    }
    this.#page = clampPdfPage(this.#page, this.#slots.length);
    this.#options.onDocument(this.#slots.length);
    this.#options.onZoom(this.#zoom, this.#scale);
    this.goToPage(this.#page);
  }

  /** What `zoom` shows (1 is 100%); fit sizes the shown page's width to the view. */
  #scaleFor(zoom: PdfZoom): number {
    if (zoom !== "fit") return clampPdfZoom(zoom);
    const slot = this.#slots[this.#page - 1] ?? this.#slots[0];
    const room = this.#scroller.clientWidth - 2 * PAGES_PADDING_PX;
    if (!slot || room <= 0) return this.#scale;
    return clampPdfZoom(room / (slot.width * PixelsPerInch.PDF_TO_CSS_UNITS));
  }

  #cssScale(): number {
    return this.#scale * PixelsPerInch.PDF_TO_CSS_UNITS;
  }

  #sizeSlot(slot: PageSlot): void {
    const scale = this.#cssScale();
    const { style } = slot.div;
    style.width = `${Math.floor(slot.width * scale)}px`;
    style.height = `${Math.floor(slot.height * scale)}px`;
    style.setProperty("--scale-factor", String(scale));
    if (slot.userUnit !== 1) style.setProperty("--user-unit", String(slot.userUnit));
  }

  #applyZoom(zoom: PdfZoom, anchor: Anchor | null): void {
    const kept = zoom === "fit" ? "fit" : clampPdfZoom(zoom);
    const scale = this.#scaleFor(kept);
    const changed = scale !== this.#scale;
    this.#zoom = kept;
    this.#scale = scale;
    if (changed) {
      for (const slot of this.#slots) this.#sizeSlot(slot);
      if (anchor) this.#restoreAnchor(anchor);
      for (const slot of this.#slots) if (slot.near) void this.#draw(slot);
    }
    this.#options.onZoom(this.#zoom, this.#scale);
  }

  /** The page point under `x`, `y` of the view (CSS px from its top left). */
  #anchorAt(x: number, y: number): Anchor | null {
    const slot = this.#slotAt(this.#scroller.scrollTop + y);
    if (!slot) return null;
    const { offsetLeft, offsetTop, offsetWidth, offsetHeight } = slot.div;
    return {
      slot,
      fx: (this.#scroller.scrollLeft + x - offsetLeft) / Math.max(1, offsetWidth),
      fy: (this.#scroller.scrollTop + y - offsetTop) / Math.max(1, offsetHeight),
      x,
      y,
    };
  }

  #restoreAnchor({ slot, fx, fy, x, y }: Anchor): void {
    const { offsetLeft, offsetTop, offsetWidth, offsetHeight } = slot.div;
    this.#scroller.scrollTop = offsetTop + fy * offsetHeight - y;
    this.#scroller.scrollLeft = offsetLeft + fx * offsetWidth - x;
  }

  /** The page at `y` of the scrolled content, or the nearest one. */
  #slotAt(y: number): PageSlot | undefined {
    let low = 0;
    let high = this.#slots.length - 1;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (this.#slots[mid].div.offsetTop <= y) low = mid;
      else high = mid - 1;
    }
    return this.#slots[low];
  }

  /** The page the view shows most of; the first of those that tie. */
  #shownPage(): number {
    const top = this.#scroller.scrollTop;
    const bottom = top + this.#scroller.clientHeight;
    const start = this.#slotAt(top);
    if (!start) return this.#page;
    let best = start.number;
    let bestHeight = -1;
    for (let index = start.number - 1; index < this.#slots.length; index += 1) {
      const { offsetTop, offsetHeight } = this.#slots[index].div;
      if (offsetTop >= bottom) break;
      const shown = Math.round(
        Math.min(bottom, offsetTop + offsetHeight) - Math.max(top, offsetTop),
      );
      if (shown > bestHeight) {
        best = index + 1;
        bestHeight = shown;
      }
    }
    return best;
  }

  #notePage(page: number): void {
    if (page === this.#page) return;
    this.#page = page;
    this.#options.onPage(page);
  }

  #slotOf(target: Element): PageSlot | undefined {
    const page = Number((target as HTMLElement).dataset.page);
    return this.#slots[page - 1];
  }

  readonly #onNear = (entries: IntersectionObserverEntry[]) => {
    for (const entry of entries) {
      const slot = this.#slotOf(entry.target);
      if (!slot) continue;
      slot.near = entry.isIntersecting;
      if (slot.near) void this.#draw(slot);
      else if (!slot.kept) this.#release(slot);
    }
  };

  readonly #onKept = (entries: IntersectionObserverEntry[]) => {
    for (const entry of entries) {
      const slot = this.#slotOf(entry.target);
      if (!slot) continue;
      slot.kept = entry.isIntersecting;
      if (!slot.kept && !slot.near) this.#release(slot);
    }
  };

  async #draw(slot: PageSlot): Promise<void> {
    if (slot.busy || this.#ended) return;
    if (slot.canvas && slot.drawnScale === this.#cssScale()) return;
    slot.busy = true;
    try {
      const page = slot.proxy ?? (await this.#pageOf(slot));
      if (!page || this.#ended || !slot.near) return;
      const scale = this.#cssScale();
      const viewport = page.getViewport({ scale });
      const canvas = await this.#drawCanvas(slot, page, viewport);
      if (!canvas) return;
      if (this.#ended || !(slot.near || slot.kept)) {
        releaseCanvas(canvas);
        return;
      }
      if (slot.canvas) releaseCanvas(slot.canvas);
      slot.div.prepend(canvas);
      slot.canvas = canvas;
      slot.drawnScale = scale;
      if (!slot.textDiv) await this.#drawText(slot, page, viewport);
      if (!slot.linkDiv) await this.#drawLinks(slot, page);
    } finally {
      slot.busy = false;
    }
    // The zoom changed while it was drawn.
    if (slot.near && slot.drawnScale !== this.#cssScale()) void this.#draw(slot);
  }

  /** The page, read once; its own size replaces the first page's. */
  async #pageOf(slot: PageSlot): Promise<PDFPageProxy | null> {
    if (!this.#doc) return null;
    let page: PDFPageProxy;
    try {
      page = await this.#doc.getPage(slot.number);
    } catch {
      return null;
    }
    if (this.#ended) return null;
    slot.proxy = page;
    if (!slot.sized) {
      const own = page.getViewport({ scale: 1 });
      slot.sized = true;
      if (
        own.width !== slot.width ||
        own.height !== slot.height ||
        own.userUnit !== slot.userUnit
      ) {
        slot.width = own.width;
        slot.height = own.height;
        slot.userUnit = own.userUnit;
        this.#sizeSlot(slot);
      }
    }
    return page;
  }

  async #drawCanvas(
    slot: PageSlot,
    page: PDFPageProxy,
    viewport: PageViewport,
  ): Promise<HTMLCanvasElement | null> {
    const ratio = outputRatio(viewport.width, viewport.height);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.floor(viewport.width * ratio));
    canvas.height = Math.max(1, Math.floor(viewport.height * ratio));
    canvas.setAttribute("aria-hidden", "true");
    const render = page.render({
      canvas,
      viewport,
      transform: ratio === 1 ? undefined : [ratio, 0, 0, ratio, 0, 0],
    });
    slot.render = render;
    try {
      await render.promise;
      return canvas;
    } catch {
      // Cancelled by a release, or a page pdf.js cannot draw: it stays blank.
      releaseCanvas(canvas);
      return null;
    } finally {
      if (slot.render === render) slot.render = null;
    }
  }

  async #drawText(slot: PageSlot, page: PDFPageProxy, viewport: PageViewport): Promise<void> {
    const div = document.createElement("div");
    div.className = "textLayer";
    slot.div.append(div);
    slot.textDiv = div;
    const text = new TextLayer({
      textContentSource: page.streamTextContent({
        includeMarkedContent: true,
        disableNormalization: true,
      }),
      container: div,
      viewport,
    });
    slot.text = text;
    try {
      await text.render();
    } catch {
      return;
    } finally {
      if (slot.text === text) slot.text = null;
    }
    // Lets a selection dragged past the last line end on this page.
    const end = document.createElement("div");
    end.className = "endOfContent";
    div.append(end);
  }

  /**
   * The page's links, above its text: one to a web page or an email address
   * goes to {@link PdfViewerOptions.onLink}, one to a page of this PDF scrolls
   * there. Placed in shares of the page, so a zoom keeps them in place.
   */
  async #drawLinks(slot: PageSlot, page: PDFPageProxy): Promise<void> {
    let annotations: PdfLinkAnnotation[];
    try {
      annotations = (await page.getAnnotations({ intent: "display" })) as PdfLinkAnnotation[];
    } catch {
      return;
    }
    if (this.#ended || slot.linkDiv || !slot.canvas) return;
    const viewport = page.getViewport({ scale: 1 });
    const div = document.createElement("div");
    div.className = "upriv-pdf-links";
    for (const annotation of annotations) {
      if (annotation.subtype !== "Link" || !Array.isArray(annotation.rect)) continue;
      const url = typeof annotation.url === "string" ? markdownLinkHref(annotation.url) : null;
      const target = url ? null : await this.#destinationPage(annotation.dest);
      if (this.#ended) return;
      if (!url && target === null) continue;
      const [left, bottom, right, top] = annotation.rect as number[];
      const [x1, y1] = viewport.convertToViewportPoint(left, bottom) as number[];
      const [x2, y2] = viewport.convertToViewportPoint(right, top) as number[];
      const link = document.createElement("a");
      link.style.left = `${(Math.min(x1, x2) / viewport.width) * 100}%`;
      link.style.top = `${(Math.min(y1, y2) / viewport.height) * 100}%`;
      link.style.width = `${(Math.abs(x2 - x1) / viewport.width) * 100}%`;
      link.style.height = `${(Math.abs(y2 - y1) / viewport.height) * 100}%`;
      if (url) {
        link.href = url;
        if (!this.#options.onLink) link.target = "_blank";
        link.title = url;
        link.rel = "noopener noreferrer";
        link.setAttribute("aria-label", url);
      } else {
        link.href = `#page=${target}`;
        link.setAttribute("aria-label", this.#options.pageLabel(target as number));
      }
      link.addEventListener("click", (event) => {
        event.preventDefault();
        if (url) this.#options.onLink?.(url);
        else this.goToPage(target as number);
      });
      div.append(link);
    }
    if (this.#ended || slot.linkDiv || !slot.canvas) return;
    slot.div.append(div);
    slot.linkDiv = div;
  }

  /** The 1-based page a link's destination names in this PDF, or null. */
  async #destinationPage(dest: unknown): Promise<number | null> {
    const doc = this.#doc;
    if (!doc || dest === null || dest === undefined) return null;
    try {
      const explicit = typeof dest === "string" ? await doc.getDestination(dest) : dest;
      if (!Array.isArray(explicit) || explicit.length === 0) return null;
      const ref: unknown = explicit[0];
      const index =
        typeof ref === "number"
          ? ref
          : ref && typeof ref === "object"
            ? await doc.getPageIndex(ref as Parameters<PDFDocumentProxy["getPageIndex"]>[0])
            : null;
      return index !== null && Number.isInteger(index) && index >= 0 && index < doc.numPages
        ? index + 1
        : null;
    } catch {
      return null;
    }
  }

  #release(slot: PageSlot): void {
    slot.render?.cancel();
    slot.render = null;
    slot.text?.cancel();
    slot.text = null;
    if (slot.canvas) releaseCanvas(slot.canvas);
    slot.canvas = null;
    slot.drawnScale = 0;
    slot.textDiv?.remove();
    slot.textDiv = null;
    slot.linkDiv?.remove();
    slot.linkDiv = null;
    slot.proxy?.cleanup();
  }

  readonly #onScroll = () => {
    if (this.#pageFrame) return;
    this.#pageFrame = requestAnimationFrame(() => {
      this.#pageFrame = 0;
      if (this.#slots.length) this.#notePage(this.#shownPage());
    });
  };

  readonly #onResize = () => {
    if (this.#zoom !== "fit" || this.#resizeFrame) return;
    this.#resizeFrame = requestAnimationFrame(() => {
      this.#resizeFrame = 0;
      if (this.#slots.length) this.#applyZoom("fit", this.#anchorAt(0, 0));
    });
  };

  readonly #onWheel = (event: WheelEvent) => {
    if (!(event.ctrlKey || event.metaKey) || !this.#slots.length) return;
    event.preventDefault();
    this.#wheelFactor *= wheelZoomFactor(
      event.deltaY,
      event.deltaMode === WheelEvent.DOM_DELTA_LINE,
    );
    if (!this.#wheelAnchor) {
      const rect = this.#scroller.getBoundingClientRect();
      this.#wheelAnchor = this.#anchorAt(event.clientX - rect.left, event.clientY - rect.top);
    }
    if (this.#wheelFrame) return;
    this.#wheelFrame = requestAnimationFrame(() => {
      this.#wheelFrame = 0;
      const factor = this.#wheelFactor;
      const anchor = this.#wheelAnchor;
      this.#wheelFactor = 1;
      this.#wheelAnchor = null;
      this.#applyZoom(this.#scale * factor, anchor);
    });
  };

  #touchCenter(touches: TouchList): { x: number; y: number; distance: number } {
    const rect = this.#scroller.getBoundingClientRect();
    const [a, b] = [touches[0], touches[1]];
    return {
      x: (a.clientX + b.clientX) / 2 - rect.left,
      y: (a.clientY + b.clientY) / 2 - rect.top,
      distance: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY),
    };
  }

  readonly #onTouchStart = (event: TouchEvent) => {
    if (event.touches.length !== 2 || !this.#slots.length) return;
    const { x, y, distance } = this.#touchCenter(event.touches);
    const anchor = this.#anchorAt(x, y);
    if (!anchor || distance <= 0) return;
    this.#pinch = { distance, scale: this.#scale, anchor };
    this.#pinchRatio = 1;
    this.#pages.style.transformOrigin = `${this.#scroller.scrollLeft + x}px ${this.#scroller.scrollTop + y}px`;
  };

  readonly #onTouchMove = (event: TouchEvent) => {
    const pinch = this.#pinch;
    if (!pinch || event.touches.length !== 2) return;
    event.preventDefault();
    const { x, y, distance } = this.#touchCenter(event.touches);
    const target = clampPdfZoom(pinch.scale * (distance / pinch.distance));
    this.#pinchRatio = target / pinch.scale;
    pinch.anchor.x = x;
    pinch.anchor.y = y;
    // The pages follow the fingers; they are drawn again at the new zoom when the pinch ends.
    this.#pages.style.transform = `scale(${this.#pinchRatio})`;
  };

  readonly #onTouchEnd = (event: TouchEvent) => {
    const pinch = this.#pinch;
    if (!pinch || event.touches.length >= 2) return;
    this.#pinch = null;
    this.#pages.style.transform = "";
    this.#pages.style.transformOrigin = "";
    if (this.#pinchRatio !== 1) this.#applyZoom(pinch.scale * this.#pinchRatio, pinch.anchor);
  };

  readonly #onPointerDown = (event: PointerEvent) => {
    const layer = (event.target as Element | null)?.closest?.(".textLayer");
    layer?.classList.add("selecting");
  };

  readonly #onPointerUp = () => {
    this.#pages.querySelectorAll(".textLayer.selecting").forEach((layer) => {
      layer.classList.remove("selecting");
    });
  };
}

/**
 * Shows a PDF read by range through `readRange`, so no byte of it reaches a
 * file: pages in one scroll, drawn near the view and let go far from it, with
 * their text for selection and copy, and their links. pdf.js runs without its
 * WebAssembly decoders, XFA forms, scripts, or annotation layer: the viewer
 * draws only the links, and one to a web page or an email address passes
 * `markdownLinkHref` before it reaches {@link PdfViewerOptions.onLink}.
 */
export function createPdfViewer(options: PdfViewerOptions): PdfViewer {
  return new PdfViewerCore(options);
}
