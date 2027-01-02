import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  View,
  type PressableProps,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { Icon, type IconName } from "@/components/icons";
import { useTheme } from "@/theme/ThemeContext";
import { CONTROL_HEIGHT_MD, radii, spacing } from "@/theme/tokens";
import { Text } from "./Text";

type Variant = "primary" | "secondary" | "accent" | "ghost" | "danger";
type Size = "xs" | "sm" | "md";

interface ButtonProps extends Omit<PressableProps, "children"> {
  label: string;
  variant?: Variant;
  size?: Size;
  busy?: boolean;
  /** Leading icon — desktop Button+Icon parity (e.g. New vault). */
  icon?: IconName;
  style?: StyleProp<ViewStyle>;
}

export function Button({
  label,
  variant = "primary",
  size = "md",
  busy = false,
  icon,
  disabled,
  style,
  ...rest
}: ButtonProps) {
  const { colors } = useTheme();
  const isDisabled = Boolean(disabled || busy);
  const bg =
    variant === "primary"
      ? colors.primary
      : variant === "accent"
        ? colors.accent
        : variant === "danger"
          ? colors.errorContainer
          : "transparent";
  const labelColor =
    variant === "primary"
      ? colors.onPrimary
      : variant === "danger"
        ? colors.onErrorContainer
        : variant === "accent"
          ? colors.accentForeground
          : colors.onSurface;
  const outlined = variant === "ghost" || variant === "secondary";

  return (
    <Pressable
      accessibilityRole="button"
      disabled={isDisabled}
      style={({ pressed }) => [
        styles.base,
        styles[size],
        {
          backgroundColor: bg,
          borderWidth: outlined ? 1 : 0,
          borderColor: colors.outlineVariant,
        },
        pressed && !isDisabled ? styles.pressed : null,
        isDisabled ? styles.disabled : null,
        style,
      ]}
      {...rest}
    >
      {busy ? (
        <ActivityIndicator color={outlined ? colors.accent : labelColor} />
      ) : (
        <View style={styles.content}>
          {icon ? <Icon name={icon} size={ICON_SIZE[size]} color={labelColor} /> : null}
          <Text style={[styles.label, LABEL_STYLE[size], { color: labelColor }]}>{label}</Text>
        </View>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  base: {
    borderRadius: radii.sm,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: spacing.lg,
  },
  content: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
  },
  /** Chrome next to a window title. */
  xs: { height: 24, minHeight: 24, paddingHorizontal: spacing.sm },
  /** Desktop Button `sm` / `md` (`h-8` / `h-10`). */
  sm: { height: 32, minHeight: 32, paddingHorizontal: spacing.md },
  md: { height: CONTROL_HEIGHT_MD, minHeight: CONTROL_HEIGHT_MD },
  pressed: { opacity: 0.85 },
  disabled: { opacity: 0.45 },
  label: { fontSize: 15, fontWeight: "600" },
  xsLabel: { fontSize: 12, fontWeight: "600" },
  smLabel: { fontSize: 13, fontWeight: "600" },
});

const ICON_SIZE: Record<Size, number> = { xs: 14, sm: 16, md: 18 };
const LABEL_STYLE = { xs: styles.xsLabel, sm: styles.smLabel, md: null } as const;
