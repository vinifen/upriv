import {
  createContext,
  forwardRef,
  useCallback,
  useContext,
  useImperativeHandle,
  useMemo,
  useRef,
  type ReactNode,
} from "react";
import { ScrollView, View, type ScrollViewProps, type ViewProps } from "react-native";
import type { DragPane } from "@upriv/shared/react";
import { spacing } from "@/theme/tokens";

interface ScrollPane {
  /** Scrolls until `view` shows whole. */
  reveal: (view: View) => void;
  /** The pane as a drag that starts now scrolls it. */
  dragPane: () => DragPane;
}

const PaneContext = createContext<ScrollPane>({
  reveal: () => undefined,
  dragPane: () => ({ measure: () => undefined, scrollBy: () => undefined }),
});

/** The `RevealScrollView` around the caller. */
export function useScrollPane(): ScrollPane {
  return useContext(PaneContext);
}

/**
 * A `ScrollView` whose content can bring one of its own views into sight, as
 * `scrollIntoView` does on desktop: it scrolls only as far as it must, and a
 * view taller than the pane shows from its top. It also scrolls under a drag
 * held near its edge.
 */
export const RevealScrollView = forwardRef<ScrollView, ScrollViewProps & { children?: ReactNode }>(
  function RevealScrollView({ children, onLayout, onScroll, ...props }, ref) {
    const pane = useRef<ScrollView>(null);
    const content = useRef<View>(null);
    // React Native takes this prop, and its types leave it out.
    const inner = { innerViewRef: content };
    const shown = useRef({ y: 0, height: 0 });
    useImperativeHandle(ref, () => pane.current as ScrollView);

    const dragPane = useCallback((): DragPane => {
      const room = shown.current.height;
      let y = shown.current.y;
      let top = 0;
      let bottom = 0;
      let end = 0;
      // The pane stays where it is on screen while a drag lasts.
      content.current?.measureInWindow((_x, contentTop, _width, height) => {
        top = contentTop + shown.current.y;
        bottom = top + room;
        end = Math.max(0, height - room);
      });
      return {
        measure: (report) => report(top, bottom),
        scrollBy: (by) => {
          y = Math.max(0, Math.min(end, y + by));
          pane.current?.scrollTo({ y, animated: false });
        },
      };
    }, []);

    const reveal = useCallback((view: View) => {
      if (!content.current) return;
      view.measureLayout(content.current, (_x, y, _width, height) => {
        const top = Math.max(0, y - spacing.sm);
        const bottom = y + height + spacing.sm;
        const { y: from, height: room } = shown.current;
        if (top < from || bottom - top > room) pane.current?.scrollTo({ y: top, animated: true });
        else if (bottom > from + room) pane.current?.scrollTo({ y: bottom - room, animated: true });
      });
    }, []);
    const scrollPane = useMemo(() => ({ reveal, dragPane }), [reveal, dragPane]);

    return (
      <ScrollView
        {...props}
        {...inner}
        ref={pane}
        scrollEventThrottle={16}
        onLayout={(event) => {
          shown.current.height = event.nativeEvent.layout.height;
          onLayout?.(event);
        }}
        onScroll={(event) => {
          shown.current.y = event.nativeEvent.contentOffset.y;
          onScroll?.(event);
        }}
      >
        <PaneContext.Provider value={scrollPane}>{children}</PaneContext.Provider>
      </ScrollView>
    );
  },
);

/** A panel that opens inside the pane: the pane scrolls once, until it shows whole. */
export function RevealedView(props: ViewProps) {
  const { reveal } = useScrollPane();
  const view = useRef<View>(null);
  const revealed = useRef(false);
  return (
    <View
      {...props}
      ref={view}
      onLayout={() => {
        if (revealed.current || !view.current) return;
        revealed.current = true;
        reveal(view.current);
      }}
    />
  );
}
