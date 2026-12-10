import { useRef } from "react";
import { StyleSheet, View } from "react-native";
import type { ImageZoom } from "@upriv/shared";
import { useTranslation } from "@/i18n";
import { FullscreenButton, ViewerButton, ZoomStepper } from "../ViewerControls";

/**
 * Controls of an image: zoom − and +, Fit, which a second press turns off back
 * to the zoom it had, and full screen.
 */
export function ImageControls({
  zoom,
  scale,
  fullscreen,
  onStep,
  onZoom,
  onFullscreen,
}: {
  zoom: ImageZoom;
  /** What the zoom shows (1 is 100%). */
  scale: number;
  fullscreen: boolean;
  onStep: (direction: 1 | -1) => void;
  onZoom: (zoom: ImageZoom) => void;
  onFullscreen: () => void;
}) {
  const { t } = useTranslation();
  const fit = zoom === "fit";
  /** The zoom before Fit, which a second press goes back to. */
  const beforeFit = useRef<number | null>(null);
  if (typeof zoom === "number") beforeFit.current = zoom;
  const toggleFit = () => {
    if (!fit) onZoom("fit");
    else if (beforeFit.current !== null) onZoom(beforeFit.current);
  };

  return (
    <View style={styles.row}>
      <ZoomStepper scale={scale} onStep={onStep} />
      <ViewerButton
        label={t("modal.file_manager.image.fit")}
        icon="image"
        selected={fit}
        onPress={toggleFit}
      />
      <FullscreenButton fullscreen={fullscreen} onToggle={onFullscreen} />
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 0 },
});
