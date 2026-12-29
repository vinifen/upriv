import { Text } from "react-native";
import { useTheme } from "@/theme";

/** Why what a window started failed, on a line of its own above the footer's buttons. */
export function FooterFailure({ children }: { children: string }) {
  const { colors, typography } = useTheme();
  return (
    <Text
      accessibilityRole="alert"
      accessibilityLiveRegion="polite"
      style={[typography.caption, { color: colors.onErrorContainer }]}
    >
      {children}
    </Text>
  );
}
