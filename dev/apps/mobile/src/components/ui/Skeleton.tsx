import type { ReactNode } from "react";
import {
  Animated,
  type DimensionValue,
  StyleSheet,
  type StyleProp,
  View,
  type ViewStyle,
} from "react-native";
import { useSkeletonDrawn } from "@upriv/shared/react";
import { usePulseOpacity } from "@/hooks/usePulseOpacity";
import { useTheme } from "@/theme";
import { colorAlpha, radii, spacing } from "@/theme/tokens";

interface SkeletonProps {
  /** What is being read, for a screen reader. */
  label: string;
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
}

/**
 * What stands in the place of what a short read brings. Its bars hold that
 * room from the start, so nothing moves, and are drawn only once the read
 * takes longer than a blink. Give it a `key` where one read follows another.
 */
export function Skeleton({ label, style, children }: SkeletonProps) {
  const drawn = useSkeletonDrawn();
  const pulse = usePulseOpacity(drawn);
  return (
    <Animated.View
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={label}
      accessibilityState={{ busy: true }}
      style={[style, { opacity: drawn ? pulse : 0 }]}
    >
      {children}
    </Animated.View>
  );
}

function useSkeletonFill() {
  return { backgroundColor: colorAlpha(useTheme().colors.onSurfaceVariant, 0.2) };
}

/** A line of text on its way. */
export function SkeletonBar({ width }: { width: DimensionValue }) {
  return <View style={[styles.bar, useSkeletonFill(), { width }]} />;
}

/** A card on its way: an option, or a folder of a list. */
export function SkeletonCard({ height }: { height: number }) {
  return <View style={[styles.card, useSkeletonFill(), { height }]} />;
}

const LINE_WIDTHS = ["92%", "68%", "80%", "52%", "74%"] as const;

/** The skeleton of a window's text, or of a form. */
export function ContentSkeleton({ label }: { label: string }) {
  return (
    <Skeleton label={label} style={styles.content}>
      {LINE_WIDTHS.map((width) => (
        <SkeletonBar key={width} width={width} />
      ))}
    </Skeleton>
  );
}

const styles = StyleSheet.create({
  bar: { height: 10, borderRadius: 4 },
  card: { borderRadius: radii.md },
  content: { gap: spacing.md, paddingVertical: spacing.sm, minHeight: 160 },
});
