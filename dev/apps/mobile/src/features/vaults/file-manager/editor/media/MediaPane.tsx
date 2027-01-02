import { useEffect, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, StyleSheet, View } from "react-native";
import { getUprivMediaView, type UprivMediaViewHandle } from "upriv-core";
import { fileBaseName, vaultFileLanguageFromPath } from "@upriv/shared";
import { useElapsed, usePlaybackActivity } from "@upriv/shared/react";
import { Icon } from "@/components/icons";
import { Text } from "@/components/ui/Text";
import { useTranslation } from "@/i18n";
import { subscribeLeaveFullscreen } from "@/lib/fullscreen";
import { noteIdleActivity } from "@/lib/idleActivity";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";
import type { FileManagerApi } from "../../hooks/useVaultFileManager";
import { EditorPathBar } from "../EditorPathBar";
import { UnlockedFolderAction } from "../UnlockedFolderAction";
import { FullscreenButton } from "../ViewerControls";

/** Why a file does not play: a format the player cannot take, or bytes core could not read. */
type MediaFailure = "unsupported" | "read_failed";

function Notice({
  kicker,
  body,
  children,
}: {
  kicker: string;
  body: string;
  children?: ReactNode;
}) {
  const { colors, typography } = useTheme();
  return (
    <View style={[styles.notice, { backgroundColor: colors.surfaceContainerHigh }]}>
      <Text style={[typography.caption, styles.kicker, { color: colors.onSurfaceVariant }]}>
        {kicker}
      </Text>
      <Text style={[typography.body, styles.body, { color: colors.onSurfaceVariant }]}>{body}</Text>
      {children}
    </View>
  );
}

/**
 * An audio or video tab, played from RAM by the phone's player
 * (`UprivMediaView`, Media3), which reads the file by range from core in
 * Kotlin: no byte of it passes through here or reaches a file. The player's
 * own controls, and nothing on the lock screen, in the notifications, or on
 * another device. It pauses while its file manager is hidden and while Upriv
 * is not on screen; playing counts as activity for auto-close, paused does
 * not. It starts where its file was, and says where it is as it plays, on a
 * pause, and when it goes (`useMediaPositions`). A video with no picture
 * plays in the audio layout. Mounted once per file version (the parent keys
 * it by path, size, and stamp).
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
  const { colors, typography } = useTheme();
  const NativeMediaView = getUprivMediaView();
  const playerRef = useRef<UprivMediaViewHandle>(null);
  const name = fileBaseName(path);
  const kind = vaultFileLanguageFromPath(path) === "video" ? "video" : "audio";
  const [start] = useState(() => fm.mediaPosition(path, stamp));
  const [failure, setFailure] = useState<MediaFailure | null>(null);
  const [noPicture, setNoPicture] = useState(false);
  const [ready, setReady] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [openedAt] = useState(Date.now);
  const opening = useElapsed(size > 0 && !ready && failure === null ? openedAt : null);
  usePlaybackActivity(playing, noteIdleActivity);

  useEffect(
    () =>
      subscribeLeaveFullscreen(() => {
        void playerRef.current?.exitFullscreen().catch(() => undefined);
      }),
    [],
  );

  // Another tab, or a closed one: where it was goes into the workspace.
  const { saveMediaPosition } = fm;
  useEffect(() => () => saveMediaPosition(path), [saveMediaPosition, path]);

  if (size === 0 || failure) {
    return (
      <View style={styles.column}>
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
      </View>
    );
  }

  const showsPicture = kind === "video" && !noPicture;
  const muted = { color: colors.onSurfaceVariant };

  // One player for the tab: the audio layout keeps it in its place, so a video
  // found to have no picture goes on in the same player.
  return (
    <View style={styles.column}>
      <EditorPathBar vaultName={vaultName} path={path}>
        {showsPicture && ready ? (
          <FullscreenButton
            fullscreen={false}
            onToggle={() => void playerRef.current?.enterFullscreen().catch(() => undefined)}
          />
        ) : null}
      </EditorPathBar>
      <View
        style={[
          showsPicture ? styles.videoStage : styles.audioStage,
          { backgroundColor: colors.surfaceContainerHigh },
        ]}
      >
        {showsPicture ? null : (
          <View style={[styles.audioHead, ready ? null : styles.hidden]}>
            <Icon name="music" size={40} color={colors.onSurfaceVariant} />
            <Text numberOfLines={1} style={[typography.body, { color: colors.onSurface }]}>
              {name}
            </Text>
          </View>
        )}
        <View
          pointerEvents={ready ? "auto" : "none"}
          style={[showsPicture ? styles.video : styles.audio, ready ? null : styles.hidden]}
        >
          {/* Expo Go has no player: the pane shows its preview notice instead of this tab. */}
          {NativeMediaView ? (
            <NativeMediaView
              ref={playerRef}
              style={styles.fill}
              accessibilityLabel={t("modal.file_manager.media.label", { name })}
              vaultId={fm.vaultId}
              path={path}
              size={size}
              kind={kind}
              start={start}
              active={active}
              onReady={() => setReady(true)}
              onPlayingChange={({ nativeEvent }) => {
                setPlaying(nativeEvent.playing);
                // The player says where it is first, so a pause saves where it stopped.
                if (!nativeEvent.playing) saveMediaPosition(path);
              }}
              onPosition={({ nativeEvent }) =>
                fm.keepMediaPosition(path, stamp, nativeEvent.seconds)
              }
              onNoPicture={() => setNoPicture(true)}
              onFailed={({ nativeEvent }) => {
                setPlaying(false);
                setFailure(nativeEvent.kind);
                fm.mediaFailed();
              }}
            />
          ) : null}
        </View>
        {noPicture ? (
          <View style={styles.audioFoot}>
            <Text style={[typography.caption, styles.body, muted]}>
              {t("modal.file_manager.media.no_picture_body", { name })}
            </Text>
            <UnlockedFolderAction fm={fm} path={path} />
          </View>
        ) : null}
        {!ready && opening?.visible ? (
          <View style={styles.cover} pointerEvents="none" accessibilityLiveRegion="polite">
            <ActivityIndicator size="small" color={colors.accent} />
            <Text style={[typography.body, muted]}>
              {t("modal.file_manager.viewer.loading", { name })}
            </Text>
          </View>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  column: { flex: 1, minHeight: 0, minWidth: 0 },
  fill: { flex: 1 },
  hidden: { opacity: 0 },
  videoStage: { flex: 1, minHeight: 0 },
  video: { flex: 1, backgroundColor: "#000" },
  audioStage: {
    flex: 1,
    minHeight: 0,
    alignItems: "center",
    justifyContent: "center",
    gap: spacing.sm,
    padding: spacing.md,
  },
  audioHead: { alignItems: "center", gap: spacing.sm, maxWidth: "100%" },
  audio: { width: "100%", maxWidth: 480, height: 180 },
  audioFoot: { alignItems: "center", gap: spacing.sm },
  cover: {
    ...StyleSheet.absoluteFillObject,
    alignItems: "center",
    justifyContent: "center",
    gap: spacing.sm,
  },
  notice: {
    flex: 1,
    minHeight: 0,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: spacing.xl,
    gap: spacing.sm,
  },
  kicker: {
    textTransform: "uppercase",
    letterSpacing: 0.8,
    fontWeight: "600",
    textAlign: "center",
  },
  body: { textAlign: "center", maxWidth: 360 },
});
