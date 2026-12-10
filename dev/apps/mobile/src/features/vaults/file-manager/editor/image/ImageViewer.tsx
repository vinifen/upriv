import { useEffect, useRef, useState } from "react";
import { StyleSheet, View } from "react-native";
import type { ImageZoom } from "@upriv/shared";
import { useTranslation } from "@/i18n";
import { useTheme } from "@/theme";
import { EditorPathBar } from "../EditorPathBar";
import { ImageControls } from "./ImageControls";
import { useImageFullscreen } from "./ImageFullscreen";
import { ZoomableImage, type ZoomableImageHandle } from "./ZoomableImage";

/**
 * An image tab: the path bar with zoom, Fit, and full screen, and the image,
 * which opens whole (Fit) and never above 100%. Two fingers zoom it, one moves
 * it while zoomed, and a double tap goes from Fit to a close-up and back. Full
 * screen shows it over everything, and ends when its file manager is hidden or
 * the tab goes.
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
  const { colors } = useTheme();
  const imageRef = useRef<ZoomableImageHandle>(null);
  const [shown, setShown] = useState<{ zoom: ImageZoom; scale: number } | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const showFullscreen = useImageFullscreen();
  const label = t("modal.file_manager.viewer.image_label", { name });

  useEffect(() => {
    if (!active) setFullscreen(false);
  }, [active]);

  useEffect(() => {
    if (!fullscreen || !active) return;
    return showFullscreen({ src, name, label, onExit: () => setFullscreen(false) });
  }, [active, fullscreen, label, name, showFullscreen, src]);

  return (
    <View style={[styles.column, { backgroundColor: colors.surfaceContainerHigh }]}>
      <EditorPathBar vaultName={vaultName} path={path}>
        {shown ? (
          <ImageControls
            zoom={shown.zoom}
            scale={shown.scale}
            fullscreen={false}
            onStep={(direction) => imageRef.current?.step(direction)}
            onZoom={(zoom) => imageRef.current?.zoomTo(zoom)}
            onFullscreen={() => setFullscreen(true)}
          />
        ) : null}
      </EditorPathBar>
      <ZoomableImage
        ref={imageRef}
        src={src}
        label={label}
        onZoom={(zoom, scale) => setShown({ zoom, scale })}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  column: { flex: 1, minHeight: 0, minWidth: 0 },
});
