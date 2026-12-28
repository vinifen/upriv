import { useEffect, useRef, type ReactNode } from "react";
import { findNodeHandle, View, type StyleProp, type ViewStyle } from "react-native";
import { getUprivCoreNative } from "upriv-core";

interface CoveredScreenProps {
  /** Something fills the screen over this one. */
  covered: boolean;
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
}

/**
 * A screen another one opens over. While it is covered it is out of reach of
 * a touch, of a screen reader, and of a keyboard: React Native has no prop for
 * the last one, so the native module keeps the focus out.
 */
export function CoveredScreen({ covered, style, children }: CoveredScreenProps) {
  const viewRef = useRef<View>(null);

  useEffect(() => {
    if (!covered || !viewRef.current) return;
    const native = getUprivCoreNative();
    const tag = findNodeHandle(viewRef.current);
    if (!native || tag === null) return;
    void native.setFocusBlocked(tag, true).catch(() => undefined);
    return () => void native.setFocusBlocked(tag, false).catch(() => undefined);
  }, [covered]);

  return (
    <View
      ref={viewRef}
      collapsable={false}
      style={style}
      pointerEvents={covered ? "none" : "auto"}
      accessibilityElementsHidden={covered}
      importantForAccessibility={covered ? "no-hide-descendants" : "auto"}
    >
      {children}
    </View>
  );
}
