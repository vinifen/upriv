import { Animated, StyleSheet, View } from "react-native";
import { useSkeletonDrawn } from "@upriv/shared/react";
import { usePulseOpacity } from "@/hooks/usePulseOpacity";
import { useTheme } from "@/theme";
import { colorAlpha, spacing } from "@/theme/tokens";

const ROW_WIDTHS = ["92%", "68%", "80%", "52%", "74%"] as const;

/** Holds the room of what a short read brings, and draws bars there while it lasts. */
export function ContentSkeleton({ label }: { label: string }) {
  const { colors } = useTheme();
  const drawn = useSkeletonDrawn();
  const pulse = usePulseOpacity(drawn);
  const fill = { backgroundColor: colorAlpha(colors.onSurfaceVariant, 0.22) };

  return (
    <View accessible accessibilityRole="progressbar" accessibilityLabel={label} style={styles.wrap}>
      {ROW_WIDTHS.map((width) => (
        <Animated.View
          key={width}
          style={[styles.bar, fill, { width, opacity: drawn ? pulse : 0 }]}
        />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: spacing.md, paddingVertical: spacing.sm, minHeight: 160 },
  bar: { height: 12, borderRadius: 4 },
});
