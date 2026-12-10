import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import {
  Animated,
  Image,
  PanResponder,
  PixelRatio,
  StyleSheet,
  View,
  type GestureResponderEvent,
  type NativeTouchEvent,
} from "react-native";
import {
  clampImageZoom,
  IMAGE_ZOOM_MAX,
  imageCloseUpScale,
  imageFitScale,
  imageScale,
  placeImage,
  stepImageZoom,
  type ImagePlacement,
  type ImageSize,
  type ImageZoom,
  type ViewPoint,
} from "@upriv/shared";

/** Room kept around an image shown whole. */
const FIT_INSET = 16;
/** A touch that moves less than this is a tap. */
const TAP_SLOP = 8;
/** Two taps this close in time and place are a double tap. */
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_SLOP = 32;

const CENTER: ViewPoint = { x: 0, y: 0 };

/** The touch in progress, with where the area sits on the page. */
type Gesture =
  | { kind: "tap"; origin: ViewPoint; page: ViewPoint; time: number }
  | { kind: "drag"; origin: ViewPoint; from: ViewPoint; start: ImagePlacement }
  | { kind: "pinch"; origin: ViewPoint; from: ViewPoint; span: number; start: ImagePlacement }
  /** A drag while the image fits: nothing to move. */
  | { kind: "none"; origin: ViewPoint };

export interface ZoomableImageHandle {
  /** Zoom − or + through the steps, around the middle. */
  step(direction: 1 | -1): void;
  /** Zoom to `zoom` around the middle. */
  zoomTo(zoom: ImageZoom): void;
}

/**
 * An image the fingers move: it opens whole (Fit), never above 100% (one
 * decoded pixel per screen pixel). Two fingers zoom it around them, one moves
 * it while zoomed, and a double tap goes from Fit to a close-up at the tap and
 * back. The image is drawn once at Fit and moved by transform.
 */
export const ZoomableImage = forwardRef<
  ZoomableImageHandle,
  {
    /** The image as a `data:` URL, decoded in RAM. */
    src: string;
    label: string;
    /** The zoom and what it shows (1 is 100%), once the image's size is known. */
    onZoom: (zoom: ImageZoom, scale: number) => void;
    /** A single tap, once no second one follows. */
    onTap?: () => void;
  }
>(function ZoomableImage({ src, label, onZoom, onTap }, ref) {
  /** The image's size in dp at 100%. */
  const [natural, setNatural] = useState<ImageSize | null>(null);
  const [view, setView] = useState<ImageSize>({ width: 0, height: 0 });
  const [zoom, setZoom] = useState<ImageZoom>("fit");
  const fit = natural
    ? imageFitScale(natural, {
        width: view.width - 2 * FIT_INSET,
        height: view.height - 2 * FIT_INSET,
      })
    : 1;
  const latest = useRef({ natural, view, fit, onTap, onZoom });
  latest.current = { natural, view, fit, onTap, onZoom };
  /** The zoom asked for last: steps that come before it renders build on it. */
  const askedZoom = useRef<ImageZoom>("fit");
  const placement = useRef<ImagePlacement>({ scale: 1, x: 0, y: 0 });
  const [scaleValue] = useState(() => new Animated.Value(1));
  const [shift] = useState(() => new Animated.ValueXY({ x: 0, y: 0 }));
  const gesture = useRef<Gesture | null>(null);
  const lastTap = useRef<{ time: number; at: ViewPoint } | null>(null);
  const tapTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // One source object while the URL stays: the image is not compared or loaded again on a zoom.
  const source = useMemo(() => ({ uri: src }), [src]);

  const controls = useMemo(() => {
    /** Show `next`: the image is drawn at Fit, so the transform scales by `scale / fit`. */
    const apply = (next: ImagePlacement) => {
      placement.current = next;
      scaleValue.setValue(next.scale / latest.current.fit);
      shift.setValue({ x: next.x, y: next.y });
    };
    /** Zoom to `next`, keeping the image point at `at` where it is. */
    const zoomAt = (next: ImageZoom, at: ViewPoint) => {
      const { natural: size, view: box, fit: fitScale } = latest.current;
      if (!size) return;
      apply(placeImage(placement.current, imageScale(next, fitScale), at, at, size, box));
      askedZoom.current = next;
      setZoom(next);
    };
    /** The end of a pinch or a drag: the scale it reached, as a zoom. */
    const settle = () => {
      zoomAt(clampImageZoom(placement.current.scale, latest.current.fit), CENTER);
    };
    const tapped = (at: ViewPoint, time: number) => {
      const previous = lastTap.current;
      if (
        previous &&
        time - previous.time <= DOUBLE_TAP_MS &&
        Math.hypot(at.x - previous.at.x, at.y - previous.at.y) <= DOUBLE_TAP_SLOP
      ) {
        lastTap.current = null;
        if (tapTimer.current) clearTimeout(tapTimer.current);
        tapTimer.current = null;
        const fitScale = latest.current.fit;
        zoomAt(
          askedZoom.current === "fit"
            ? clampImageZoom(imageCloseUpScale(fitScale), fitScale)
            : "fit",
          at,
        );
        return;
      }
      lastTap.current = { time, at };
      if (!latest.current.onTap) return;
      tapTimer.current = setTimeout(() => {
        tapTimer.current = null;
        latest.current.onTap?.();
      }, DOUBLE_TAP_MS);
    };
    return { apply, zoomAt, settle, tapped };
  }, [scaleValue, shift]);

  useImperativeHandle(
    ref,
    () => ({
      step: (direction) =>
        controls.zoomAt(stepImageZoom(askedZoom.current, direction, latest.current.fit), CENTER),
      zoomTo: (next) =>
        controls.zoomAt(next === "fit" ? next : clampImageZoom(next, latest.current.fit), CENTER),
    }),
    [controls],
  );

  // A new size or view keeps the zoom (Fit follows it), within what the image allows.
  useEffect(() => {
    if (!natural) return;
    const asked = askedZoom.current;
    const next = asked === "fit" ? asked : clampImageZoom(asked, fit);
    controls.apply(
      placeImage(placement.current, imageScale(next, fit), CENTER, CENTER, natural, view),
    );
    askedZoom.current = next;
    setZoom(next);
  }, [controls, fit, natural, view]);

  useEffect(() => {
    if (natural) latest.current.onZoom(zoom, imageScale(zoom, fit));
  }, [fit, natural, zoom]);

  useEffect(
    () => () => {
      if (tapTimer.current) clearTimeout(tapTimer.current);
    },
    [],
  );

  const responder = useMemo(() => {
    /** A touch, from the view's center. */
    const pointOf = (touch: NativeTouchEvent, origin: ViewPoint): ViewPoint => {
      const box = latest.current.view;
      return {
        x: touch.pageX - origin.x - box.width / 2,
        y: touch.pageY - origin.y - box.height / 2,
      };
    };
    const end = (event: GestureResponderEvent, finished: boolean) => {
      const current = gesture.current;
      gesture.current = null;
      if (!current) return;
      if (current.kind === "tap") {
        if (finished) controls.tapped(pointOf(event.nativeEvent, current.origin), Date.now());
        return;
      }
      if (current.kind !== "none") controls.settle();
    };
    return PanResponder.create({
      onStartShouldSetPanResponder: () => latest.current.natural !== null,
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: (event) => {
        const { pageX, pageY, locationX, locationY } = event.nativeEvent;
        gesture.current = {
          kind: "tap",
          // The image takes no touches, so each one lands on the area itself.
          origin: { x: pageX - locationX, y: pageY - locationY },
          page: { x: pageX, y: pageY },
          time: Date.now(),
        };
      },
      onPanResponderMove: (event) => {
        const current = gesture.current;
        const { natural: size, view: box, fit: fitScale } = latest.current;
        if (!current || !size) return;
        const { origin } = current;
        const touches = event.nativeEvent.touches;
        if (touches.length >= 2) {
          const a = pointOf(touches[0], origin);
          const b = pointOf(touches[1], origin);
          const middle = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
          const span = Math.hypot(a.x - b.x, a.y - b.y);
          if (current.kind !== "pinch" || current.span <= 0) {
            gesture.current = {
              kind: "pinch",
              origin,
              from: middle,
              span,
              start: placement.current,
            };
            return;
          }
          const grown = current.start.scale * (span / current.span);
          const scale = Math.min(IMAGE_ZOOM_MAX, Math.max(fitScale, grown));
          controls.apply(placeImage(current.start, scale, current.from, middle, size, box));
          return;
        }
        const touch = touches[0] ?? event.nativeEvent;
        const at = pointOf(touch, origin);
        if (current.kind === "pinch") {
          // A finger lifted: the other goes on as a drag from where it is.
          gesture.current = { kind: "drag", origin, from: at, start: placement.current };
          return;
        }
        if (current.kind === "tap") {
          const moved = Math.hypot(touch.pageX - current.page.x, touch.pageY - current.page.y);
          if (moved < TAP_SLOP) return;
          gesture.current =
            placement.current.scale > fitScale
              ? { kind: "drag", origin, from: at, start: placement.current }
              : { kind: "none", origin };
          return;
        }
        if (current.kind === "drag") {
          const { start } = current;
          controls.apply(placeImage(start, start.scale, current.from, at, size, box));
        }
      },
      onPanResponderRelease: (event) => end(event, true),
      onPanResponderTerminate: (event) => end(event, false),
    });
  }, [controls]);

  return (
    <View
      style={styles.area}
      accessible
      accessibilityRole="image"
      accessibilityLabel={label}
      onLayout={(event) => {
        const { width, height } = event.nativeEvent.layout;
        setView((current) =>
          current.width === width && current.height === height ? current : { width, height },
        );
      }}
      {...responder.panHandlers}
    >
      <Animated.View
        pointerEvents="none"
        style={[
          styles.stage,
          {
            transform: [{ translateX: shift.x }, { translateY: shift.y }, { scale: scaleValue }],
          },
        ]}
      >
        {/* `center` draws the image whole and never above 100%: the Fit the zoom starts from. */}
        <Image
          source={source}
          resizeMode="center"
          style={styles.image}
          onLoad={({ nativeEvent: { source } }) => {
            const ratio = PixelRatio.get();
            setNatural(
              source.width > 0 && source.height > 0
                ? { width: source.width / ratio, height: source.height / ratio }
                : null,
            );
          }}
        />
      </Animated.View>
    </View>
  );
});

const styles = StyleSheet.create({
  area: { flex: 1, minHeight: 0, overflow: "hidden" },
  stage: {
    position: "absolute",
    top: FIT_INSET,
    right: FIT_INSET,
    bottom: FIT_INSET,
    left: FIT_INSET,
  },
  image: { width: "100%", height: "100%" },
});
