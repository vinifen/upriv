import { describe, expect, it, vi } from "vitest";
import { AUDIO_EXTENSIONS, VIDEO_EXTENSIONS } from "../../../shared/src/domain/file-tree/language";
import {
  isMediaStreamUrl,
  MEDIA_FEATURES_OFF,
  MEDIA_MIME_TYPES,
  MEDIA_PULL_BYTES,
  MEDIA_SCHEME,
  MEDIA_SCHEME_PRIVILEGES,
  MediaStreamRegistry,
  mediaFileSize,
  mediaMimeFromPath,
  mediaResponse,
  parseByteRange,
  rangeBody,
  rangeBytes,
  streamsEndedBy,
  type MediaStreamTarget,
} from "../mediaStream";

const MIB = 1024 * 1024;

function target(patch: Partial<MediaStreamTarget> = {}): MediaStreamTarget {
  return { vaultId: "notes", path: "/trip.mp4", size: 10, mime: "video/mp4", ...patch };
}

/** Reads the file of `size` bytes whose byte `i` is `i % 256`. */
function patternRead(size: number) {
  return vi.fn(async (offset: number, length: number) => {
    const end = Math.min(size, offset + length);
    return Uint8Array.from({ length: Math.max(0, end - offset) }, (_, i) => (offset + i) % 256);
  });
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
  }
  return Buffer.concat(parts);
}

function request(url: string, range?: string, method = "GET") {
  const headers = new Headers(range === undefined ? {} : { range });
  return { method, url, headers };
}

describe("the media scheme", () => {
  it("streams, is secure, and stays out of fetch(), CORS, and the page's CSP", () => {
    expect(MEDIA_SCHEME_PRIVILEGES).toEqual({
      scheme: MEDIA_SCHEME,
      privileges: { standard: true, secure: true, stream: true, supportFetchAPI: false },
    });
  });

  it("turns off media keys and the system's media surfaces", () => {
    expect([...MEDIA_FEATURES_OFF]).toEqual(["HardwareMediaKeyHandling", "MediaSessionService"]);
  });
});

describe("parseByteRange", () => {
  it("serves the whole file without a Range header", () => {
    expect(parseByteRange(null, 10)).toEqual({ start: 0, end: 10, partial: false });
    expect(parseByteRange(undefined, 0)).toEqual({ start: 0, end: 0, partial: false });
  });

  it("reads an open, a closed, and a suffix range", () => {
    expect(parseByteRange("bytes=4-", 10)).toEqual({ start: 4, end: 10, partial: true });
    expect(parseByteRange("bytes=2-5", 10)).toEqual({ start: 2, end: 6, partial: true });
    expect(parseByteRange("bytes=0-0", 10)).toEqual({ start: 0, end: 1, partial: true });
    expect(parseByteRange("bytes=-3", 10)).toEqual({ start: 7, end: 10, partial: true });
    expect(parseByteRange(" Bytes=1-2 ", 10)).toEqual({ start: 1, end: 3, partial: true });
  });

  it("keeps a range's end within the file", () => {
    expect(parseByteRange("bytes=8-99", 10)).toEqual({ start: 8, end: 10, partial: true });
    expect(parseByteRange("bytes=-99", 10)).toEqual({ start: 0, end: 10, partial: true });
    expect(parseByteRange(`bytes=0-${"9".repeat(400)}`, 10)).toEqual({
      start: 0,
      end: 10,
      partial: true,
    });
  });

  it("refuses what the file cannot give", () => {
    for (const header of [
      "bytes=10-",
      "bytes=12-20",
      "bytes=5-3",
      "bytes=-0",
      "bytes=-",
      "bytes=0-1,4-5",
      "items=0-1",
      "bytes 0-1",
      "bytes=a-b",
      "",
    ]) {
      expect(parseByteRange(header, 10), header).toBe("unsatisfiable");
    }
    expect(parseByteRange("bytes=0-", 0)).toBe("unsatisfiable");
  });
});

describe("mediaMimeFromPath", () => {
  it("serves every video and audio extension the file manager plays, and only those", () => {
    for (const extension of VIDEO_EXTENSIONS) {
      expect(mediaMimeFromPath(`/clip${extension}`), extension).toMatch(/^video\//);
    }
    for (const extension of AUDIO_EXTENSIONS) {
      expect(mediaMimeFromPath(`/song${extension}`), extension).toMatch(/^audio\//);
    }
    expect(Object.keys(MEDIA_MIME_TYPES).sort()).toEqual(
      [...VIDEO_EXTENSIONS, ...AUDIO_EXTENSIONS].sort(),
    );
  });

  it("reads the extension of the name, whatever its case", () => {
    expect(mediaMimeFromPath("/Trip/CLIP.MP4")).toBe("video/mp4");
    expect(mediaMimeFromPath("/a.mp4/notes.txt")).toBeNull();
    expect(mediaMimeFromPath("/mp4")).toBeNull();
    expect(mediaMimeFromPath("/old.ogv")).toBeNull();
    expect(mediaMimeFromPath("/report.pdf")).toBeNull();
  });
});

describe("MediaStreamRegistry", () => {
  it("names each stream by a random token of 32 bytes", () => {
    const streams = new MediaStreamRegistry();
    const a = streams.open(target());
    const b = streams.open(target());
    expect(a.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.token).not.toBe(b.token);
    expect(a.url).toBe(`upriv-media://stream/${a.token}`);
    expect(streams.get(a.url)).toMatchObject(target());
  });

  it("answers only the exact address of an open token", () => {
    const streams = new MediaStreamRegistry(() => "token");
    const { url } = streams.open(target());
    expect(streams.get(url)).not.toBeNull();
    for (const other of [
      "upriv-media://stream/other",
      "upriv-media://other/token",
      "upriv-media://stream/token?x=1",
      "upriv-media://stream/token#t=1",
      "https://stream/token",
      "not a url",
    ]) {
      expect(streams.get(other), other).toBeNull();
    }
  });

  it("refuses a closed token and stops what it still sends", () => {
    const streams = new MediaStreamRegistry();
    const { token, url } = streams.open(target());
    const { closed } = streams.get(url)!;
    streams.close(token);
    expect(streams.get(url)).toBeNull();
    expect(closed.aborted).toBe(true);
    streams.close(token);
  });

  it("closes one vault's streams, or all of them", () => {
    const streams = new MediaStreamRegistry();
    const notes = streams.open(target());
    const trips = streams.open(target({ vaultId: "trips" }));
    streams.closeVault("notes");
    expect(streams.get(notes.url)).toBeNull();
    expect(streams.get(trips.url)).not.toBeNull();
    streams.clear();
    expect(streams.get(trips.url)).toBeNull();
  });

  it("keeps its own copy of what a stream serves", () => {
    const streams = new MediaStreamRegistry();
    const file = { ...target() };
    const { url } = streams.open(file);
    file.size = 99;
    expect(streams.get(url)?.size).toBe(10);
  });
});

describe("isMediaStreamUrl", () => {
  it("knows an address of the scheme", () => {
    expect(isMediaStreamUrl("upriv-media://stream/x")).toBe(true);
    expect(isMediaStreamUrl("UPRIV-MEDIA://stream/x")).toBe(true);
    expect(isMediaStreamUrl("blob:file:///a")).toBe(false);
    expect(isMediaStreamUrl("nonsense")).toBe(false);
  });
});

describe("streamsEndedBy", () => {
  it("ends a vault's streams when its session opens or ends", () => {
    for (const method of ["vault_open", "vault_close", "vault_import_into", "vault_rebuild"]) {
      expect(streamsEndedBy(method, { id: " notes " }), method).toEqual({ vaultId: "notes" });
      expect(streamsEndedBy(method, {}), method).toBeNull();
    }
  });

  it("ends every stream when the data folder changes", () => {
    expect(streamsEndedBy("data_folder_apply", {})).toBe("all");
    expect(streamsEndedBy("data_folder_search", undefined)).toBe("all");
  });

  it("ends none for any other call", () => {
    expect(streamsEndedBy("vault_fs_read_range", { id: "notes" })).toBeNull();
    expect(streamsEndedBy("vault_list", undefined)).toBeNull();
  });
});

describe("core's answers", () => {
  it("reads a file's size, and no file as none", () => {
    expect(mediaFileSize({ fits: true, size: 5_000_000_000, stamp: "sha256:a" })).toBe(
      5_000_000_000,
    );
    expect(mediaFileSize({ fits: false, size: 0, stamp: "" })).toBeNull();
    expect(mediaFileSize({ size: -1, stamp: "sha256:a" })).toBeNull();
    expect(mediaFileSize({ size: 1.5, stamp: "sha256:a" })).toBeNull();
    expect(mediaFileSize(null)).toBeNull();
  });

  it("decodes a read's bytes and refuses an answer without them", () => {
    expect([...rangeBytes({ contentB64: "AQID", size: 3 })]).toEqual([1, 2, 3]);
    expect(() => rangeBytes({})).toThrow("media read failed");
    expect(() => rangeBytes(null)).toThrow("media read failed");
  });
});

describe("rangeBody", () => {
  it("reads only as its reader asks, at most 1 MiB at a time, and ends at its end", async () => {
    const size = 2 * MIB + 5;
    const read = patternRead(size);
    const body = rangeBody(read, 3, size, new AbortController().signal);
    await Promise.resolve();
    expect(read).not.toHaveBeenCalled();
    const bytes = await readAll(body);
    expect(bytes.length).toBe(size - 3);
    expect(bytes[0]).toBe(3);
    expect(bytes[bytes.length - 1]).toBe((size - 1) % 256);
    expect(read.mock.calls).toEqual([
      [3, MEDIA_PULL_BYTES],
      [3 + MIB, MEDIA_PULL_BYTES],
      [3 + 2 * MIB, 2],
    ]);
  });

  it("asks for the next part only once the last one was taken", async () => {
    const read = patternRead(3 * MIB);
    const reader = rangeBody(read, 0, 3 * MIB, new AbortController().signal).getReader();
    await reader.read();
    await Promise.resolve();
    expect(read).toHaveBeenCalledTimes(1);
    await reader.read();
    expect(read).toHaveBeenCalledTimes(2);
    await reader.cancel();
  });

  it("fails on a short read or a failed one, naming no file", async () => {
    const discarded = Uint8Array.of(42);
    const short = rangeBody(async () => discarded, 0, 4, new AbortController().signal);
    await expect(readAll(short)).rejects.toThrow("media read failed");
    expect(discarded[0]).toBe(0);
    const failed = rangeBody(
      async () => {
        throw new Error("vault_path_not_found: /secret/trip.mp4");
      },
      0,
      4,
      new AbortController().signal,
    );
    const error = await readAll(failed).catch((reason: unknown) => reason);
    expect(String(error)).toBe("Error: media read failed");
  });

  it("leaves bytes already delivered to the player intact after cancellation", async () => {
    const bytes = Uint8Array.of(1, 2, 3, 4);
    const reader = rangeBody(async () => bytes, 0, 4, new AbortController().signal).getReader();
    const result = await reader.read();
    await reader.cancel();
    expect(result.value).toEqual(Uint8Array.of(1, 2, 3, 4));
  });

  it("drops a read that lands after its reader let go", async () => {
    let land: (bytes: Uint8Array) => void = () => undefined;
    const read = vi.fn(
      () =>
        new Promise<Uint8Array>((resolve) => {
          land = resolve;
        }),
    );
    const reader = rangeBody(read, 0, 4, new AbortController().signal).getReader();
    const pending = reader.read();
    await vi.waitFor(() => expect(read).toHaveBeenCalled());
    await reader.cancel();
    const discarded = Uint8Array.of(1, 2, 3, 4);
    land(discarded);
    await vi.waitFor(() => expect(discarded).toEqual(new Uint8Array(4)));
    await expect(pending).resolves.toEqual({ done: true, value: undefined });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("stops at once when its token closes, and drops the read in flight", async () => {
    const closer = new AbortController();
    let land: (bytes: Uint8Array) => void = () => undefined;
    const read = vi.fn(
      () =>
        new Promise<Uint8Array>((resolve) => {
          land = resolve;
        }),
    );
    const reader = rangeBody(read, 0, 4, closer.signal).getReader();
    const pending = reader.read();
    await vi.waitFor(() => expect(read).toHaveBeenCalled());
    closer.abort();
    await expect(pending).rejects.toThrow("media stream closed");
    const discarded = Uint8Array.of(1, 2, 3, 4);
    land(discarded);
    await vi.waitFor(() => expect(discarded).toEqual(new Uint8Array(4)));
  });

  it("does not start for a token already closed", async () => {
    const closer = new AbortController();
    closer.abort();
    const read = vi.fn(async () => new Uint8Array(4));
    await expect(readAll(rangeBody(read, 0, 4, closer.signal))).rejects.toThrow(
      "media stream closed",
    );
    expect(read).not.toHaveBeenCalled();
  });
});

describe("mediaResponse", () => {
  function serving(size = 10) {
    const streams = new MediaStreamRegistry();
    const { url } = streams.open(target({ size }));
    const read = vi.fn(async (_stream: MediaStreamTarget, offset: number, length: number) =>
      patternRead(size)(offset, length),
    );
    return { streams, url, read };
  }

  it("answers only GET", () => {
    const { streams, url, read } = serving();
    const response = mediaResponse(request(url, undefined, "POST"), streams, read);
    expect(response.status).toBe(405);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(read).not.toHaveBeenCalled();
  });

  it("refuses a token that is not open", () => {
    const { streams, read } = serving();
    const response = mediaResponse(request("upriv-media://stream/nope"), streams, read);
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("serves the whole file, read on demand, with nothing cached", async () => {
    const { streams, url, read } = serving();
    const response = mediaResponse(request(url), streams, read);
    expect(response.status).toBe(200);
    expect(Object.fromEntries(response.headers)).toEqual({
      "content-type": "video/mp4",
      "content-length": "10",
      "accept-ranges": "bytes",
      "cache-control": "no-store",
    });
    expect([...(await readAll(response.body!))]).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(read.mock.calls[0]?.slice(1)).toEqual([0, 10]);
    expect(read.mock.calls[0]?.[0]).toMatchObject({ vaultId: "notes", path: "/trip.mp4" });
  });

  it("serves a range as a part of the file", async () => {
    const { streams, url, read } = serving();
    const response = mediaResponse(request(url, "bytes=7-"), streams, read);
    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe("bytes 7-9/10");
    expect(response.headers.get("content-length")).toBe("3");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect([...(await readAll(response.body!))]).toEqual([7, 8, 9]);
  });

  it("refuses a range the file cannot give, with its size", () => {
    const { streams, url, read } = serving();
    const response = mediaResponse(request(url, "bytes=10-"), streams, read);
    expect(response.status).toBe(416);
    expect(response.headers.get("content-range")).toBe("bytes */10");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(read).not.toHaveBeenCalled();
  });

  it("serves an empty file with no body", () => {
    const { streams, url, read } = serving(0);
    const response = mediaResponse(request(url), streams, read);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-length")).toBe("0");
    expect(response.body).toBeNull();
  });

  it("stops a response when its token closes", async () => {
    const { streams, url } = serving(4 * MIB);
    const read = vi.fn(async () => new Uint8Array(MEDIA_PULL_BYTES));
    const reader = mediaResponse(request(url), streams, read).body!.getReader();
    await reader.read();
    streams.clear();
    await expect(reader.read()).rejects.toThrow("media stream closed");
  });
});
