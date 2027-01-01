import type { ReactNode } from "react";
import {
  Pressable,
  StyleSheet,
  type GestureResponderEvent,
  type Insets,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { Icon, type IconName } from "@/components/icons";
import { useTheme } from "@/theme";
import { radii, spacing } from "@/theme/tokens";

/** The least a button takes, wide and tall. */
export const ICON_BUTTON_SIZE = 40;

interface IconButtonProps {
  /** Accessibility label (desktop `aria-label` / title). */
  label: string;
  onPress?: (event: GestureResponderEvent) => void;
  disabled?: boolean;
  /** Named glyph — ignored when `children` is provided. */
  icon?: IconName;
  size?: number;
  tone?: "default" | "muted" | "accent" | "danger";
  children?: ReactNode;
  /** How far past its edges a touch still counts. A tight row sets less. */
  hitSlop?: number | Insets;
  style?: StyleProp<ViewStyle>;
}

/** Icon-only control — desktop `IconButton` parity. */
export function IconButton({
  label,
  onPress,
  disabled,
  icon,
  size = 22,
  tone = "muted",
  children,
  hitSlop = 8,
  style,
}: IconButtonProps) {
  const { colors } = useTheme();
  const color =
    tone === "accent"
      ? colors.accent
      : tone === "danger"
        ? colors.onErrorContainer
        : tone === "default"
          ? colors.onSurface
          : colors.onSurfaceVariant;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      hitSlop={hitSlop}
      onPress={onPress}
      style={({ pressed }) => [styles.base, { opacity: disabled ? 0.4 : pressed ? 0.7 : 1 }, style]}
    >
      {children ?? (icon ? <Icon name={icon} size={size} color={color} /> : null)}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  base: {
    minWidth: ICON_BUTTON_SIZE,
    minHeight: ICON_BUTTON_SIZE,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: radii.md,
    padding: spacing.xs,
  },
});
