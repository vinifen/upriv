import { StyleSheet } from "react-native";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";
import { Text } from "./Text";

/**
 * Why a window's primary action asks for a second press. It sits above the
 * footer's buttons and out of the flow, so they stay exactly where they are.
 */
export function FooterNotice({ children }: { children: string }) {
  const { colors, typography } = useTheme();
  return (
    <Text
      accessibilityLiveRegion="polite"
      style={[
        typography.caption,
        styles.notice,
        { backgroundColor: colors.surfaceContainerHigh, color: colors.onErrorContainer },
      ]}
    >
      {children}
    </Text>
  );
}

const styles = StyleSheet.create({
  notice: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: "100%",
    paddingBottom: spacing.xs,
  },
});
