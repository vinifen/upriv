import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { BackHandler, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { getUprivCoreNative } from "upriv-core";
import type { ImageZoom } from "@upriv/shared";
import { Text } from "@/components/ui/Text";
import { subscribeLeaveFullscreen } from "@/lib/fullscreen";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";
import { ImageControls } from "./ImageControls";
import { ZoomableImage, type ZoomableImageHandle } from "./ZoomableImage";

/** An image that fills the screen, for as long as the viewer that shows it wants it there. */
export interface FullscreenImage {
  /** The image as a `data:` URL, decoded in RAM. */
  src: string;
  name: string;
  label: string;
  /** Leave full screen: back, the controls, or Upriv asking (`leaveFullscreen`). */
  onExit: () => void;
}

/** Fill the screen with `image` until the returned function is called. */
type ShowFullscreenImage = (image: FullscreenImage) => () => void;

const ImageFullscreenContext = createContext<ShowFullscreenImage | null>(null);

export function useImageFullscreen(): ShowFullscreenImage {
  const show = useContext(ImageFullscreenContext);
  if (!show) throw new Error("useImageFullscreen requires ImageFullscreenProvider");
  return show;
}

function setSystemBarsHidden(hidden: boolean) {
  void getUprivCoreNative()
    ?.setSystemBarsHidden(hidden)
    .catch(() => undefined);
}

function FullscreenOverlay({ image }: { image: FullscreenImage }) {
  const { colors, typography } = useTheme();
  const insets = useSafeAreaInsets();
  const imageRef = useRef<ZoomableImageHandle>(null);
  const [shown, setShown] = useState<{ zoom: ImageZoom; scale: number } | null>(null);
  const [controls, setControls] = useState(true);
  const exit = useRef(image.onExit);
  exit.current = image.onExit;

  useEffect(() => {
    setSystemBarsHidden(true);
    const back = BackHandler.addEventListener("hardwareBackPress", () => {
      exit.current();
      return true;
    });
    const unsubscribe = subscribeLeaveFullscreen(() => exit.current());
    return () => {
      unsubscribe();
      back.remove();
      setSystemBarsHidden(false);
    };
  }, []);

  return (
    <View style={styles.overlay} accessibilityViewIsModal>
      <ZoomableImage
        ref={imageRef}
        src={image.src}
        label={image.label}
        onZoom={(zoom, scale) => setShown({ zoom, scale })}
        onTap={() => setControls((on) => !on)}
      />
      {controls ? (
        <View
          style={[
            styles.bar,
            {
              backgroundColor: colors.surfaceContainerHigh,
              paddingTop: insets.top + 4,
              paddingLeft: insets.left + spacing.md,
              paddingRight: insets.right + spacing.sm,
            },
          ]}
        >
          <Text
            numberOfLines={1}
            style={[typography.caption, styles.name, { color: colors.onSurface }]}
          >
            {image.name}
          </Text>
          {shown ? (
            <ImageControls
              zoom={shown.zoom}
              scale={shown.scale}
              fullscreen
              onStep={(direction) => imageRef.current?.step(direction)}
              onZoom={(zoom) => imageRef.current?.zoomTo(zoom)}
              onFullscreen={() => exit.current()}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

/**
 * Where an image tab fills the screen: over the file manager and its dock,
 * with the status and navigation bars hidden. It opens at Fit; a tap shows or
 * hides its controls. The image stays only while the viewer that showed it
 * holds it there, so a tab that closes or a file manager that goes takes it
 * along.
 */
export function ImageFullscreenProvider({ children }: { children: ReactNode }) {
  const [image, setImage] = useState<FullscreenImage | null>(null);
  const show = useCallback<ShowFullscreenImage>((next) => {
    const held = { ...next };
    setImage(held);
    return () => setImage((current) => (current === held ? null : current));
  }, []);

  return (
    <ImageFullscreenContext.Provider value={show}>
      {children}
      {image ? <FullscreenOverlay image={image} /> : null}
    </ImageFullscreenContext.Provider>
  );
}

const styles = StyleSheet.create({
  overlay: {
    ...StyleSheet.absoluteFillObject,
    zIndex: 200,
    elevation: 200,
    backgroundColor: "#000",
  },
  bar: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    paddingBottom: 4,
  },
  name: { flex: 1, minWidth: 0 },
});
