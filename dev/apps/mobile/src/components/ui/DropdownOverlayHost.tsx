import {
  createContext,
  forwardRef,
  useCallback,
  useContext,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { BackHandler, StyleSheet, View } from "react-native";

interface OverlayOrigin {
  x: number;
  y: number;
}

interface Overlay {
  node: ReactNode;
  /** What the Back button does while it shows. */
  close: () => void;
}

interface DropdownOverlayApi {
  /** Replace the single full-screen overlay layer (menus, not RN Modal). */
  setOverlay: (overlay: Overlay | null, ownerId: string) => void;
  /** Window origin of the overlay host — convert `measure()` pageX/pageY into overlay space. */
  measureHostOrigin: () => Promise<OverlayOrigin>;
}

export interface DropdownOverlayHandle {
  /** The Back button closes the menu that shows. False with none. */
  back: () => boolean;
}

const DropdownOverlayContext = createContext<DropdownOverlayApi | null>(null);

export function useDropdownOverlay(): DropdownOverlayApi {
  const ctx = useContext(DropdownOverlayContext);
  if (!ctx) {
    throw new Error("useDropdownOverlay requires DropdownOverlayProvider");
  }
  return ctx;
}

/**
 * Same window as the app tree — avoids Android RN Modal / measureInWindow
 * coordinate skew that misplaces anchored menus. A window that is an RN Modal
 * takes the Back button before `BackHandler` hears of it, so it asks `back`
 * first.
 */
export const DropdownOverlayProvider = forwardRef<DropdownOverlayHandle, { children?: ReactNode }>(
  function DropdownOverlayProvider({ children }, ref) {
    const rootRef = useRef<View>(null);
    const ownerIdRef = useRef<string | null>(null);
    const closeRef = useRef<(() => void) | null>(null);
    const [overlay, setOverlayState] = useState<ReactNode>(null);
    const setOverlay = useCallback((next: Overlay | null, ownerId: string) => {
      if (next === null) {
        if (ownerIdRef.current !== null && ownerIdRef.current !== ownerId) return;
        ownerIdRef.current = null;
        closeRef.current = null;
        setOverlayState(null);
        return;
      }
      ownerIdRef.current = ownerId;
      closeRef.current = next.close;
      setOverlayState(next.node);
    }, []);
    const back = useCallback(() => {
      if (closeRef.current === null) return false;
      closeRef.current();
      return true;
    }, []);
    useImperativeHandle(ref, () => ({ back }), [back]);
    const shown = overlay !== null;
    useEffect(() => {
      if (!shown) return;
      const sub = BackHandler.addEventListener("hardwareBackPress", back);
      return () => sub.remove();
    }, [back, shown]);
    const measureHostOrigin = useCallback((): Promise<OverlayOrigin> => {
      return new Promise((resolve) => {
        const node = rootRef.current;
        if (!node) {
          resolve({ x: 0, y: 0 });
          return;
        }
        node.measure((_x, _y, _w, _h, pageX, pageY) => {
          resolve({
            x: Number.isFinite(pageX) ? pageX : 0,
            y: Number.isFinite(pageY) ? pageY : 0,
          });
        });
      });
    }, []);
    const api = useMemo(() => ({ setOverlay, measureHostOrigin }), [setOverlay, measureHostOrigin]);

    return (
      <DropdownOverlayContext.Provider value={api}>
        <View ref={rootRef} collapsable={false} style={styles.root}>
          <View style={styles.content}>{children}</View>
          {shown ? (
            <View style={styles.layer} pointerEvents="box-none">
              {overlay}
            </View>
          ) : null}
        </View>
      </DropdownOverlayContext.Provider>
    );
  },
);

const styles = StyleSheet.create({
  root: { flex: 1 },
  content: { flex: 1 },
  layer: {
    ...StyleSheet.absoluteFillObject,
    zIndex: 10000,
    elevation: 10000,
  },
});
