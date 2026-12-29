/**
 * The page `UprivPdfView` (modules/upriv-core) loads: the shared pdf.js viewer,
 * fed by ranges Kotlin reads from core for the one file the view holds. It
 * talks to Kotlin only through the `uprivPdf` channel that androidx.webkit
 * gives this origin.
 */
import type { PdfZoom } from "@upriv/shared";
import { createPdfViewer, type PdfViewer } from "@upriv/shared/pdf-viewer";

interface HostChannel {
  postMessage(message: string): void;
  onmessage: ((event: { data: string }) => void) | null;
}

/** What Kotlin opens the page with: the view's `options` prop as RN set it. */
interface OpenOptions {
  size: number;
  page: number;
  zoom: PdfZoom;
  /** The label of a page, with `{page}` where its number goes. */
  pageLabel: string;
}

type HostMessage =
  | { type: "open"; options: OpenOptions }
  | { type: "range"; id: number; b64: string }
  | { type: "rangeFailed"; id: number; code: string }
  | { type: "goToPage"; page: number }
  | { type: "setZoom"; zoom: PdfZoom }
  | { type: "password"; password: string };

const host = (window as unknown as { uprivPdf?: HostChannel }).uprivPdf;
const reads = new Map<number, { resolve(bytes: Uint8Array): void; reject(error: Error): void }>();
let nextRead = 1;
let viewer: PdfViewer | null = null;

function send(message: Record<string, unknown>): void {
  host?.postMessage(JSON.stringify(message));
}

function bytesOf(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function readRange(offset: number, length: number): Promise<Uint8Array> {
  const id = nextRead;
  nextRead += 1;
  return new Promise((resolve, reject) => {
    reads.set(id, { resolve, reject });
    send({ type: "read", id, offset, length });
  });
}

function open(options: OpenOptions): void {
  const container = document.getElementById("pdf");
  if (viewer || !container) return;
  viewer = createPdfViewer({
    container,
    size: options.size,
    readRange,
    page: options.page,
    zoom: options.zoom,
    pageLabel: (page) => options.pageLabel.replace("{page}", String(page)),
    onDocument: (pages) => send({ type: "event", name: "document", pages }),
    onPage: (page) => send({ type: "event", name: "page", page }),
    onZoom: (zoom, scale) => send({ type: "event", name: "zoom", zoom, scale }),
    onPassword: (wrong) => send({ type: "event", name: "password", wrong }),
    onLink: (url) => send({ type: "event", name: "link", url }),
    onFailed: (failure) => {
      const code =
        failure.kind === "read" && failure.error instanceof Error ? failure.error.message : "";
      send({ type: "event", name: "failed", kind: failure.kind, code });
      viewer?.destroy();
      viewer = null;
    },
  });
}

function settle(id: number, outcome: { bytes: Uint8Array } | { code: string }): void {
  const read = reads.get(id);
  if (!read) return;
  reads.delete(id);
  if ("bytes" in outcome) read.resolve(outcome.bytes);
  else read.reject(new Error(outcome.code));
}

if (host) {
  host.onmessage = (event) => {
    const message = JSON.parse(event.data) as HostMessage;
    switch (message.type) {
      case "open":
        try {
          open(message.options);
        } catch {
          // The page and pdf.js are always the same, so what throws here is a
          // WebView that lacks something they call.
          send({ type: "event", name: "failed", kind: "unsupported", code: "" });
        }
        break;
      case "range":
        settle(message.id, { bytes: bytesOf(message.b64) });
        break;
      case "rangeFailed":
        settle(message.id, { code: message.code });
        break;
      case "goToPage":
        viewer?.goToPage(message.page);
        break;
      case "setZoom":
        viewer?.setZoom(message.zoom);
        break;
      case "password":
        viewer?.submitPassword(message.password);
        break;
    }
  };
  send({ type: "ready" });
}
