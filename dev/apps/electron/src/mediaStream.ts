import { randomBytes } from "node:crypto";

/**
 * The scheme the window plays audio and video from: `upriv-media://stream/<token>`.
 * Main serves each request by range from core, in RAM; no byte reaches a file.
 */
export const MEDIA_SCHEME = "upriv-media";

/**
 * Registered before the app is ready. A standard, secure scheme that streams,
 * that `fetch()` cannot reach, that keeps the page's CSP, and that answers no
 * other origin (no CORS).
 */
export const MEDIA_SCHEME_PRIVILEGES = {
  scheme: MEDIA_SCHEME,
  privileges: { standard: true, secure: true, stream: true, supportFetchAPI: false },
} as const;

/**
 * Chromium features that would show playback outside the window: media keys
 * and the system's media surfaces (MPRIS on Linux, the media overlay on Windows).
 */
export const MEDIA_FEATURES_OFF = ["HardwareMediaKeyHandling", "MediaSessionService"] as const;

/** The most one read asks core for (`vault_fs_read_range` takes up to 4 MiB). */
export const MEDIA_PULL_BYTES = 1024 * 1024;

/** Random bytes in a stream's token: it is the only key to its file. */
const MEDIA_TOKEN_BYTES = 32;

const STREAM_HOST = "stream";

/**
 * The type each audio and video extension is served as. The same extensions as
 * `VIDEO_EXTENSIONS` and `AUDIO_EXTENSIONS` in `@upriv/shared`, which main
 * cannot import (its compile root is this folder); a test keeps them the same.
 */
export const MEDIA_MIME_TYPES: Readonly<Record<string, string>> = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".mkv": "video/x-matroska",
  ".webm": "video/webm",
  ".avi": "video/x-msvideo",
  ".3gp": "video/3gpp",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".m4b": "audio/mp4",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".opus": "audio/ogg",
  ".weba": "audio/webm",
};

/** The type an audio or video file is served as; `null` for any other file. */
export function mediaMimeFromPath(path: string): string | null {
  const lower = path.toLowerCase();
  const dot = lower.lastIndexOf(".");
  if (dot < 0 || dot < lower.lastIndexOf("/")) return null;
  return MEDIA_MIME_TYPES[lower.slice(dot)] ?? null;
}

/** The bytes a request gets: `start` up to, not including, `end`. */
export interface ByteRange {
  readonly start: number;
  readonly end: number;
  /** Asked for with a `Range` header: answered 206 with `Content-Range`. */
  readonly partial: boolean;
}

/**
 * The bytes a `Range` header asks of a file of `size` bytes. No header asks for
 * the whole file. One range only: `bytes=a-`, `bytes=a-b` (its end kept within
 * the file), or `bytes=-n` (the last n bytes). Several ranges, an empty file, a
 * start at or past the end, and anything malformed are `"unsatisfiable"`.
 */
export function parseByteRange(
  header: string | null | undefined,
  size: number,
): ByteRange | "unsatisfiable" {
  if (header === null || header === undefined) return { start: 0, end: size, partial: false };
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match || size <= 0) return "unsatisfiable";
  const [, first, last] = match;
  if (first === "") {
    const suffix = Number(last);
    if (last === "" || suffix <= 0) return "unsatisfiable";
    return { start: Math.max(0, size - suffix), end: size, partial: true };
  }
  const start = Number(first);
  if (start >= size) return "unsatisfiable";
  if (last === "") return { start, end: size, partial: true };
  const lastByte = Number(last);
  if (lastByte < start) return "unsatisfiable";
  return { start, end: Math.min(lastByte, size - 1) + 1, partial: true };
}

/** The file a stream serves. */
export interface MediaStreamTarget {
  readonly vaultId: string;
  readonly path: string;
  readonly size: number;
  readonly mime: string;
}

/** An open stream: its file, and the signal that fires when its token goes. */
export interface OpenMediaStream extends MediaStreamTarget {
  readonly closed: AbortSignal;
}

interface StreamEntry {
  readonly target: MediaStreamTarget;
  readonly closer: AbortController;
}

/**
 * The streams the window may play. Each gets a random token; a request for a
 * token not here is refused. Closing a token stops every response it is
 * still sending.
 */
export class MediaStreamRegistry {
  readonly #streams = new Map<string, StreamEntry>();
  readonly #newToken: () => string;

  constructor(newToken: () => string = () => randomBytes(MEDIA_TOKEN_BYTES).toString("base64url")) {
    this.#newToken = newToken;
  }

  open(target: MediaStreamTarget): { token: string; url: string } {
    const token = this.#newToken();
    this.#streams.set(token, { target: { ...target }, closer: new AbortController() });
    return { token, url: `${MEDIA_SCHEME}://${STREAM_HOST}/${token}` };
  }

  /** The stream `url` names, while its token is open. */
  get(url: string): OpenMediaStream | null {
    const entry = this.#streams.get(mediaStreamToken(url) ?? "");
    return entry ? { ...entry.target, closed: entry.closer.signal } : null;
  }

  close(token: string): void {
    const entry = this.#streams.get(token);
    if (!entry) return;
    this.#streams.delete(token);
    entry.closer.abort();
  }

  /** Every stream of one vault: its session is about to open or end. */
  closeVault(vaultId: string): void {
    for (const [token, entry] of this.#streams) {
      if (entry.target.vaultId === vaultId) this.close(token);
    }
  }

  clear(): void {
    for (const token of [...this.#streams.keys()]) this.close(token);
  }
}

/** The token of an `upriv-media://stream/<token>` address. */
function mediaStreamToken(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== `${MEDIA_SCHEME}:` || parsed.host !== STREAM_HOST) return null;
  if (parsed.search || parsed.hash) return null;
  return parsed.pathname.slice(1) || null;
}

/** Whether `url` is an address of this scheme. */
export function isMediaStreamUrl(url: string): boolean {
  try {
    return new URL(url).protocol === `${MEDIA_SCHEME}:`;
  } catch {
    return false;
  }
}

/**
 * Which streams a call to core ends before it runs: one vault's, when its
 * session opens or ends; all of them, when the data folder changes.
 */
export function streamsEndedBy(
  method: string,
  params: Record<string, unknown> | undefined,
): { vaultId: string } | "all" | null {
  if (method === "data_folder_apply" || method === "data_folder_search") return "all";
  if (
    method !== "vault_open" &&
    method !== "vault_close" &&
    method !== "vault_import_into" &&
    method !== "vault_rebuild"
  ) {
    return null;
  }
  const vaultId = typeof params?.id === "string" ? params.id.trim() : "";
  return vaultId ? { vaultId } : null;
}

/**
 * The size core gives for a file to stream (`vault_fs_preview_fits`); `null`
 * when no file is at that path.
 */
export function mediaFileSize(fit: unknown): number | null {
  if (typeof fit !== "object" || fit === null) return null;
  const { size, stamp } = fit as { size?: unknown; stamp?: unknown };
  if (typeof stamp !== "string" || !stamp) return null;
  return typeof size === "number" && Number.isSafeInteger(size) && size >= 0 ? size : null;
}

/** The bytes of a `vault_fs_read_range` answer. */
export function rangeBytes(reply: unknown): Uint8Array {
  const content =
    typeof reply === "object" && reply !== null
      ? (reply as { contentB64?: unknown }).contentB64
      : undefined;
  if (typeof content !== "string") throw new Error("media read failed");
  return Buffer.from(content, "base64");
}

/**
 * A response body over `[start, end)` of a file, read only when its reader
 * wants more, at most {@link MEDIA_PULL_BYTES} at a time. It fails on a read
 * that fails or comes back short, and when `closed` fires; a read that lands
 * after that is wiped. The reader hands over a fresh buffer for each pull.
 */
export function rangeBody(
  read: (offset: number, length: number) => Promise<Uint8Array>,
  start: number,
  end: number,
  closed: AbortSignal,
): ReadableStream<Uint8Array> {
  let offset = start;
  let done = false;
  let stopListening = (): void => undefined;
  const finish = (): void => {
    done = true;
    stopListening();
  };
  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        if (closed.aborted || offset >= end) {
          finish();
          if (closed.aborted) controller.error(new Error("media stream closed"));
          else controller.close();
          return;
        }
        const onClosed = (): void => {
          if (done) return;
          finish();
          controller.error(new Error("media stream closed"));
        };
        closed.addEventListener("abort", onClosed, { once: true });
        stopListening = () => closed.removeEventListener("abort", onClosed);
      },
      async pull(controller) {
        if (done) return;
        const length = Math.min(MEDIA_PULL_BYTES, end - offset);
        let bytes: Uint8Array;
        try {
          bytes = await read(offset, length);
        } catch {
          if (done) return;
          finish();
          controller.error(new Error("media read failed"));
          return;
        }
        // Once enqueued the consumer owns the bytes. Only wipe discarded reads.
        if (done || bytes.length !== length) {
          bytes.fill(0);
          if (done) return;
          finish();
          controller.error(new Error("media read failed"));
          return;
        }
        offset += length;
        controller.enqueue(bytes);
        if (offset >= end) {
          finish();
          controller.close();
        }
      },
      cancel() {
        finish();
      },
    },
    { highWaterMark: 0 },
  );
}

/** A request this scheme answers. */
export interface MediaRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: { get(name: string): string | null };
}

/**
 * The answer to one request: 405 for anything but GET, 404 for a token not
 * open, 416 for a range the file cannot give, else 200 or 206 with the bytes
 * read on demand. Nothing is cached.
 */
export function mediaResponse(
  request: MediaRequest,
  streams: MediaStreamRegistry,
  read: (stream: MediaStreamTarget, offset: number, length: number) => Promise<Uint8Array>,
): Response {
  if (request.method !== "GET") {
    return new Response(null, {
      status: 405,
      headers: { Allow: "GET", "Cache-Control": "no-store" },
    });
  }
  const stream = streams.get(request.url);
  if (!stream) return new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
  const range = parseByteRange(request.headers.get("range"), stream.size);
  if (range === "unsatisfiable") {
    return new Response(null, {
      status: 416,
      headers: { "Content-Range": `bytes */${stream.size}`, "Cache-Control": "no-store" },
    });
  }
  const headers: Record<string, string> = {
    "Content-Type": stream.mime,
    "Content-Length": String(range.end - range.start),
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-store",
  };
  if (range.partial) {
    headers["Content-Range"] = `bytes ${range.start}-${range.end - 1}/${stream.size}`;
  }
  const body =
    range.end > range.start
      ? rangeBody(
          (offset, length) => read(stream, offset, length),
          range.start,
          range.end,
          stream.closed,
        )
      : null;
  return new Response(body, { status: range.partial ? 206 : 200, headers });
}
