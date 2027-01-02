import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type SyntheticEvent,
} from "react";
import { fileBaseName, vaultFileLanguageFromPath } from "@upriv/shared";
import { useElapsed, usePlaybackActivity } from "@upriv/shared/react";
import { Icon } from "@/components/icons";
import { useTranslation } from "@/i18n";
import { noteIdleActivity } from "@/lib/idleActivity";
import type { FileManagerApi } from "../../hooks/useVaultFileManager";
import { EditorPathBar } from "../EditorPathBar";
import { UnlockedFolderAction } from "../UnlockedFolderAction";
import { useElementFullscreen } from "../useElementFullscreen";
import { FullscreenButton } from "../ViewerControls";

/** `MediaError` codes the player answers: the read (network), and the format. */
const MEDIA_ERR_NETWORK = 2;
const MEDIA_ERR_DECODE = 3;
const MEDIA_ERR_SRC_NOT_SUPPORTED = 4;

/** Why a file does not play: a format the player cannot take, or bytes core could not read. */
type MediaFailure = "unsupported" | "read_failed";

function failureOf(media: HTMLMediaElement): MediaFailure | null {
  switch (media.error?.code) {
    case MEDIA_ERR_NETWORK:
      return "read_failed";
    case MEDIA_ERR_DECODE:
    case MEDIA_ERR_SRC_NOT_SUPPORTED:
      return "unsupported";
    default:
      return null;
  }
}

/** Pause, then let go of the address and of every byte Chromium buffered from it. */
function release(media: HTMLMediaElement) {
  media.pause();
  media.removeAttribute("src");
  media.load();
}

function Notice({
  kicker,
  body,
  children,
}: {
  kicker: string;
  body: string;
  children?: ReactNode;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 bg-surface-container-high px-6 text-center">
      <p className="font-mono text-[10px] uppercase tracking-widest text-on-surface-variant">
        {kicker}
      </p>
      <p className="max-w-sm text-sm text-on-surface-variant">{body}</p>
      {children}
    </div>
  );
}

/**
 * An audio or video tab, played from RAM. Electron main serves the file by
 * range at an `upriv-media:` address only this tab holds, and the tab closes
 * it when it goes. Chromium's own controls, with no autoplay, download,
 * picture-in-picture, or casting, and nothing on a system media surface. It
 * pauses, and leaves full screen, while its file manager is hidden; playing
 * counts as activity for auto-close, paused does not. It starts where its
 * file was, and says where it is as it plays, on a pause, and when it goes
 * (`useMediaPositions`). A video with no picture plays in the audio layout.
 * Mounted once per file version (the parent keys it by path, size, and stamp).
 */
export function MediaPane({
  fm,
  vaultName,
  path,
  size,
  stamp,
  active,
}: {
  fm: FileManagerApi;
  vaultName: string;
  path: string;
  size: number;
  stamp: string;
  /** Its file manager is the one on screen. */
  active: boolean;
}) {
  const { t } = useTranslation();
  const name = fileBaseName(path);
  const video = vaultFileLanguageFromPath(path) === "video";
  const [url, setUrl] = useState<string | null>(null);
  const [failure, setFailure] = useState<MediaFailure | null>(null);
  const [noPicture, setNoPicture] = useState(false);
  const [ready, setReady] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [openedAt] = useState(Date.now);
  const opening = useElapsed(size > 0 && !ready && failure === null ? openedAt : null);
  const mediaRef = useRef<HTMLMediaElement | null>(null);
  /** A play asked for before a video showed it has no picture: the audio player takes it on. */
  const resume = useRef(false);
  const fmRef = useRef(fm);
  fmRef.current = fm;
  const { fullscreen, toggle: toggleFullscreen } = useElementFullscreen(mediaRef, active);
  usePlaybackActivity(playing, noteIdleActivity);

  /**
   * Each player element, as React mounts it; the one it replaces or removes lets
   * go of the stream and stops playing (its `pause` comes after React let go of
   * it, so `onPause` never sees it).
   */
  const bindMedia = useCallback((node: HTMLMediaElement | null) => {
    const previous = mediaRef.current;
    if (previous && previous !== node) {
      release(previous);
      setPlaying(false);
    }
    mediaRef.current = node;
    if (!node) return;
    node.disableRemotePlayback = true;
    if (node instanceof HTMLVideoElement) node.disablePictureInPicture = true;
  }, []);

  useEffect(() => {
    if (size === 0) return;
    let ended = false;
    let token: string | null = null;
    fmRef.current.openMediaStream(path).then(
      (stream) => {
        if (ended) {
          fmRef.current.closeMediaStream(stream.token);
          return;
        }
        token = stream.token;
        setUrl(stream.url);
      },
      () => {
        if (ended) return;
        setFailure("read_failed");
        fmRef.current.mediaFailed();
      },
    );
    return () => {
      ended = true;
      if (token !== null) fmRef.current.closeMediaStream(token);
    };
  }, [path, size]);

  useEffect(() => {
    if (!active) mediaRef.current?.pause();
  }, [active]);

  // Another tab, or a closed one: where it was goes into the workspace.
  useEffect(() => () => fmRef.current.saveMediaPosition(path), [path]);

  const onLoadedMetadata = (event: SyntheticEvent<HTMLMediaElement>) => {
    const media = event.currentTarget;
    if (media instanceof HTMLVideoElement && media.videoWidth === 0) {
      resume.current = !media.paused;
      setNoPicture(true);
      return;
    }
    const kept = fm.mediaPosition(path, stamp);
    if (kept > 0 && !(kept >= media.duration)) media.currentTime = kept;
    setReady(true);
    if (resume.current) {
      resume.current = false;
      void media.play().catch(() => undefined);
    }
  };

  // The release's own reset is no position: it comes once the address is gone.
  const onTimeUpdate = (event: SyntheticEvent<HTMLMediaElement>) => {
    const media = event.currentTarget;
    if (media.getAttribute("src")) fm.keepMediaPosition(path, stamp, media.currentTime);
  };

  const onEnded = () => {
    setPlaying(false);
    fm.keepMediaPosition(path, stamp, 0);
  };

  const onError = (event: SyntheticEvent<HTMLMediaElement>) => {
    const next = failureOf(event.currentTarget);
    if (!next) return;
    setFailure(next);
    fm.mediaFailed();
  };

  const showsPicture = video && !noPicture;

  if (size === 0 || failure) {
    return (
      <>
        <EditorPathBar vaultName={vaultName} path={path} />
        <Notice
          kicker={t("modal.file_manager.media.failed_kicker")}
          body={t(
            size === 0
              ? "modal.file_manager.media.empty_body"
              : failure === "unsupported"
                ? "modal.file_manager.media.unsupported_body"
                : "modal.file_manager.media.read_failed_body",
            { name },
          )}
        >
          {failure === "unsupported" ? <UnlockedFolderAction fm={fm} path={path} /> : null}
        </Notice>
      </>
    );
  }

  const player = url
    ? {
        ref: bindMedia,
        src: url,
        controls: true,
        // Named for the window's Tab cycle, which looks for `tabindex`.
        tabIndex: 0,
        preload: "metadata",
        controlsList: "nodownload noremoteplayback",
        "aria-label": t("modal.file_manager.media.label", { name }),
        onLoadedMetadata,
        onPlay: () => setPlaying(true),
        onPause: () => {
          setPlaying(false);
          fm.saveMediaPosition(path);
        },
        onEnded,
        onTimeUpdate,
        onError,
      }
    : null;

  return (
    <>
      <EditorPathBar vaultName={vaultName} path={path}>
        {showsPicture && ready ? (
          <FullscreenButton fullscreen={fullscreen} onToggle={toggleFullscreen} />
        ) : null}
      </EditorPathBar>
      <div className="relative flex min-h-0 flex-1 flex-col items-center justify-center gap-3 overflow-hidden bg-surface-container-high p-4">
        {player && showsPicture ? (
          <video
            {...player}
            className={["max-h-full max-w-full bg-black", ready ? "" : "invisible"].join(" ")}
          />
        ) : null}
        {player && !showsPicture ? (
          <div
            className={[
              "flex w-full max-w-md flex-col items-center gap-3 text-center",
              ready ? "" : "invisible",
            ].join(" ")}
          >
            <Icon name="music" size={40} className="text-on-surface-variant" />
            <p className="max-w-full truncate text-sm text-on-surface" title={name}>
              {name}
            </p>
            <audio {...player} className="w-full" />
            {noPicture ? (
              <>
                <p className="max-w-sm text-xs text-on-surface-variant">
                  {t("modal.file_manager.media.no_picture_body", { name })}
                </p>
                <UnlockedFolderAction fm={fm} path={path} />
              </>
            ) : null}
          </div>
        ) : null}
        {!ready && opening?.visible ? (
          <div
            role="status"
            className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-3"
          >
            <span className="h-6 w-6 animate-spin rounded-full border-2 border-accent/30 border-t-accent" />
            <p className="text-sm text-on-surface-variant">
              {t("modal.file_manager.viewer.loading", { name })}
            </p>
          </div>
        ) : null}
      </div>
    </>
  );
}
