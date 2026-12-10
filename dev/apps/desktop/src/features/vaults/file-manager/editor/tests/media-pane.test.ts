/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MEDIA_ACTIVITY_MS } from "@upriv/shared/react";
import { I18nProvider } from "@/i18n";
import { subscribeIdleActivity } from "@/lib/idleActivity";
import type { FileManagerApi } from "../../hooks/useVaultFileManager";
import { MediaPane } from "../media/MediaPane";

const STREAM = { token: "t0k", url: "upriv-media://stream/t0k" };

let pause: ReturnType<typeof vi.fn>;
let load: ReturnType<typeof vi.fn>;
let play: ReturnType<typeof vi.fn>;

beforeEach(() => {
  pause = vi.fn();
  load = vi.fn();
  play = vi.fn(async () => undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(pause);
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(load);
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(play);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function createFm(overrides: Partial<FileManagerApi> = {}) {
  return {
    openMediaStream: vi.fn(async () => STREAM),
    closeMediaStream: vi.fn(),
    mediaFailed: vi.fn(),
    mediaPosition: vi.fn(() => 0),
    keepMediaPosition: vi.fn(),
    saveMediaPosition: vi.fn(),
    folderPresence: null,
    osFolderAvailable: false,
    sendToFolder: vi.fn(async () => undefined),
    openInSystemFileManager: vi.fn(async () => undefined),
    ...overrides,
  } as unknown as FileManagerApi;
}

function renderPane(
  options: { path?: string; size?: number; active?: boolean; fm?: FileManagerApi } = {},
) {
  const fm = options.fm ?? createFm();
  const props = {
    fm,
    vaultName: "Personal",
    path: options.path ?? "/trip.mp4",
    size: options.size ?? 4096,
    stamp: "sha256:a",
    active: options.active ?? true,
  };
  const view = render(
    createElement(I18nProvider, { locale: "en", children: createElement(MediaPane, props) }),
  );
  const rerender = (patch: Partial<typeof props>) =>
    view.rerender(
      createElement(I18nProvider, {
        locale: "en",
        children: createElement(MediaPane, { ...props, ...patch }),
      }),
    );
  return { fm, ...view, rerender };
}

async function player(name = "trip.mp4") {
  return (await screen.findByLabelText(`Play ${name}`)) as HTMLMediaElement;
}

/** What Chromium reports once it read the file's header. */
function metadata(media: HTMLMediaElement, info: { width?: number; duration?: number } = {}) {
  let time = 0;
  Object.defineProperty(media, "currentTime", {
    configurable: true,
    get: () => time,
    set: (value: number) => {
      time = value;
    },
  });
  Object.defineProperty(media, "duration", { configurable: true, value: info.duration ?? 100 });
  if (media instanceof HTMLVideoElement) {
    Object.defineProperty(media, "videoWidth", { configurable: true, value: info.width ?? 640 });
  }
  fireEvent.loadedMetadata(media);
}

function fail(media: HTMLMediaElement, code: number) {
  Object.defineProperty(media, "error", { configurable: true, value: { code } });
  fireEvent.error(media);
}

describe("MediaPane", () => {
  it("plays its file from one stream, with no autoplay, download, picture-in-picture, or casting", async () => {
    const { fm } = renderPane();
    const video = await player();
    expect(fm.openMediaStream).toHaveBeenCalledWith("/trip.mp4");
    expect(video.tagName).toBe("VIDEO");
    expect(video.getAttribute("src")).toBe(STREAM.url);
    expect(video.controls).toBe(true);
    expect(video.getAttribute("preload")).toBe("metadata");
    expect(video.getAttribute("controlslist")).toBe("nodownload noremoteplayback");
    expect(video.hasAttribute("autoplay")).toBe(false);
    expect((video as HTMLVideoElement).disablePictureInPicture).toBe(true);
    expect(video.disableRemotePlayback).toBe(true);
    expect(play).not.toHaveBeenCalled();
  });

  it("lets go of what it buffered, then of its stream, when the tab goes", async () => {
    const steps: string[] = [];
    pause.mockImplementation(() => steps.push("pause"));
    load.mockImplementation(function (this: HTMLMediaElement) {
      steps.push(this.hasAttribute("src") ? "load with src" : "load");
    });
    const fm = createFm({ closeMediaStream: vi.fn(() => steps.push("close")) });
    const { unmount } = renderPane({ fm });
    await player();
    unmount();
    expect(steps).toEqual(["pause", "load", "close"]);
    expect(fm.closeMediaStream).toHaveBeenCalledWith("t0k");
  });

  it("closes a stream that opens after its tab went", async () => {
    let open: (stream: typeof STREAM) => void = () => undefined;
    const fm = createFm({
      openMediaStream: vi.fn(
        () =>
          new Promise<typeof STREAM>((resolve) => {
            open = resolve;
          }),
      ),
    });
    const { unmount } = renderPane({ fm });
    await waitFor(() => expect(fm.openMediaStream).toHaveBeenCalled());
    unmount();
    await act(async () => open(STREAM));
    expect(fm.closeMediaStream).toHaveBeenCalledWith("t0k");
  });

  it("pauses while its file manager is hidden", async () => {
    const { rerender } = renderPane();
    await player();
    pause.mockClear();
    rerender({ active: false });
    expect(pause).toHaveBeenCalledTimes(1);
  });

  it("goes on from where its tab was", async () => {
    const fm = createFm({ mediaPosition: vi.fn(() => 42) });
    renderPane({ fm });
    const video = await player();
    metadata(video);
    expect(fm.mediaPosition).toHaveBeenCalledWith("/trip.mp4", "sha256:a");
    expect(video.currentTime).toBe(42);
  });

  it("starts at the beginning when the kept position is past the end", async () => {
    const fm = createFm({ mediaPosition: vi.fn(() => 120) });
    renderPane({ fm });
    const video = await player();
    metadata(video, { duration: 100 });
    expect(video.currentTime).toBe(0);
  });

  it("keeps where it is while it plays, and the start once it ends", async () => {
    const { fm } = renderPane();
    const video = await player();
    metadata(video);
    video.currentTime = 12;
    fireEvent.timeUpdate(video);
    expect(fm.keepMediaPosition).toHaveBeenLastCalledWith("/trip.mp4", "sha256:a", 12);
    fireEvent.ended(video);
    expect(fm.keepMediaPosition).toHaveBeenLastCalledWith("/trip.mp4", "sha256:a", 0);
  });

  it("keeps no position from a player that let go of its stream", async () => {
    const { fm } = renderPane();
    const video = await player();
    metadata(video);
    video.removeAttribute("src");
    fireEvent.timeUpdate(video);
    expect(fm.keepMediaPosition).not.toHaveBeenCalled();
  });

  it("saves where it stopped on a pause, and where it was when its tab goes", async () => {
    const { fm, unmount } = renderPane();
    const video = await player();
    metadata(video);
    expect(fm.saveMediaPosition).not.toHaveBeenCalled();
    fireEvent.pause(video);
    expect(fm.saveMediaPosition).toHaveBeenCalledWith("/trip.mp4");
    unmount();
    expect(fm.saveMediaPosition).toHaveBeenCalledTimes(2);
    expect(fm.saveMediaPosition).toHaveBeenLastCalledWith("/trip.mp4");
  });

  it("counts as activity on play and every half minute while it plays, never while paused", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const activity = vi.fn();
    const stop = subscribeIdleActivity(activity);
    renderPane();
    const video = await player();
    metadata(video);
    vi.advanceTimersByTime(MEDIA_ACTIVITY_MS * 2);
    expect(activity).not.toHaveBeenCalled();
    fireEvent.play(video);
    expect(activity).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(MEDIA_ACTIVITY_MS);
    expect(activity).toHaveBeenCalledTimes(2);
    fireEvent.pause(video);
    vi.advanceTimersByTime(MEDIA_ACTIVITY_MS * 3);
    expect(activity).toHaveBeenCalledTimes(2);
    stop();
  });

  it("stops counting as activity once a file it was playing fails", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const activity = vi.fn();
    const stop = subscribeIdleActivity(activity);
    renderPane();
    const video = await player();
    metadata(video);
    fireEvent.play(video);
    expect(activity).toHaveBeenCalledTimes(1);
    fail(video, 2);
    expect(screen.queryByLabelText("Play trip.mp4")).toBeNull();
    vi.advanceTimersByTime(MEDIA_ACTIVITY_MS * 3);
    expect(activity).toHaveBeenCalledTimes(1);
    stop();
  });

  it("offers full screen for a video with a picture", async () => {
    renderPane();
    const video = await player();
    expect(screen.queryByRole("button", { name: "Full screen" })).toBeNull();
    metadata(video);
    video.requestFullscreen = vi.fn(async () => undefined);
    fireEvent.click(screen.getByRole("button", { name: "Full screen" }));
    expect(video.requestFullscreen).toHaveBeenCalledTimes(1);
  });

  it("leaves full screen when its file manager is hidden", async () => {
    const { rerender } = renderPane();
    const video = await player();
    metadata(video);
    const exitFullscreen = vi.fn(async () => undefined);
    Object.defineProperty(document, "exitFullscreen", {
      configurable: true,
      value: exitFullscreen,
    });
    Object.defineProperty(document, "fullscreenElement", { configurable: true, value: video });
    try {
      rerender({ active: false });
      expect(pause).toHaveBeenCalled();
      expect(exitFullscreen).toHaveBeenCalledTimes(1);
    } finally {
      Reflect.deleteProperty(document, "fullscreenElement");
      Reflect.deleteProperty(document, "exitFullscreen");
    }
  });

  it("plays a song in the audio layout, with no full screen", async () => {
    renderPane({ path: "/music/song.mp3" });
    const audio = await player("song.mp3");
    expect(audio.tagName).toBe("AUDIO");
    expect(audio.disableRemotePlayback).toBe(true);
    metadata(audio);
    expect(screen.getByText("song.mp3", { selector: "p" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Full screen" })).toBeNull();
  });

  it("plays a video with no picture as audio, saying so, with the folder's way out", async () => {
    const fm = createFm({ folderPresence: new Map([["/trip.mp4", "none"]]) });
    renderPane({ fm });
    const video = await player();
    play.mockClear();
    metadata(video, { width: 0 });
    const audio = await player();
    expect(audio.tagName).toBe("AUDIO");
    expect(audio.getAttribute("src")).toBe(STREAM.url);
    expect(video.hasAttribute("src")).toBe(false);
    expect(fm.openMediaStream).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/cannot show the picture of “trip.mp4”/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Send to folder" }));
    expect(fm.sendToFolder).toHaveBeenCalledWith(["/trip.mp4"]);
    metadata(audio);
    expect(play).not.toHaveBeenCalled();
  });

  it("says a file it cannot decode is damaged or in another format, with the folder's way out", async () => {
    for (const code of [3, 4]) {
      const fm = createFm({ osFolderAvailable: true });
      renderPane({ fm });
      fail(await player(), code);
      expect(screen.getByText(/is damaged or uses a format this player cannot play/)).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Show in unlocked folder" }));
      expect(fm.openInSystemFileManager).toHaveBeenCalledWith("/trip.mp4");
      expect(fm.mediaFailed).toHaveBeenCalledTimes(1);
      expect(screen.queryByLabelText("Play trip.mp4")).toBeNull();
      cleanup();
    }
  });

  it("says core could not read a file it was playing", async () => {
    const fm = createFm({ osFolderAvailable: true });
    renderPane({ fm });
    fail(await player(), 2);
    expect(screen.getByText("Could not read “trip.mp4” from the vault.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Show in unlocked folder" })).toBeNull();
    expect(fm.mediaFailed).toHaveBeenCalledTimes(1);
  });

  it("goes on after a load it stopped itself", async () => {
    const { fm } = renderPane();
    const video = await player();
    fail(video, 1);
    expect(screen.getByLabelText("Play trip.mp4")).toBe(video);
    expect(fm.mediaFailed).not.toHaveBeenCalled();
  });

  it("says core could not read a file whose stream did not open", async () => {
    const fm = createFm({ openMediaStream: vi.fn(async () => Promise.reject(new Error("x"))) });
    renderPane({ fm });
    expect(await screen.findByText("Could not read “trip.mp4” from the vault.")).toBeTruthy();
    expect(fm.mediaFailed).toHaveBeenCalledTimes(1);
  });

  it("says an empty file is empty, and opens no stream for it", async () => {
    const { fm } = renderPane({ size: 0 });
    expect(await screen.findByText("“trip.mp4” is empty.")).toBeTruthy();
    expect(fm.openMediaStream).not.toHaveBeenCalled();
  });
});
