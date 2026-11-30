import { Pressable, StyleSheet, View } from "react-native";
import type { MarkdownViewMode } from "@upriv/shared";
import { Icon, type IconName } from "@/components/icons";
import { useTranslation } from "@/i18n";
import { useTheme } from "@/theme";
import { colorAlpha } from "@/theme/tokens";

interface MarkdownViewToggleProps {
  mode: MarkdownViewMode;
  onChange: (mode: MarkdownViewMode) => void;
}

const SIDES: readonly { mode: MarkdownViewMode; icon: IconName }[] = [
  { mode: "source", icon: "code" },
  { mode: "preview", icon: "eye" },
];

/**
 * One switch holding both views, Code and Read, with the view in use filled.
 * A tap anywhere on it goes to the other view.
 */
export function MarkdownViewToggle({ mode, onChange }: MarkdownViewToggleProps) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const reading = mode === "preview";
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel={t("modal.file_manager.markdown.preview")}
      accessibilityState={{ checked: reading }}
      hitSlop={4}
      onPress={() => onChange(reading ? "source" : "preview")}
      style={({ pressed }) => [
        styles.track,
        {
          backgroundColor: colorAlpha(colors.surfaceContainerHighest, 0.4),
          opacity: pressed ? 0.7 : 1,
        },
      ]}
    >
      {SIDES.map((side) => {
        const active = side.mode === mode;
        return (
          <View
            key={side.mode}
            style={[
              styles.side,
              { backgroundColor: active ? colors.surfaceContainerHighest : "transparent" },
            ]}
          >
            <Icon
              name={side.icon}
              size={14}
              color={active ? colors.onSurface : colorAlpha(colors.onSurfaceVariant, 0.6)}
            />
          </View>
        );
      })}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  track: {
    flexDirection: "row",
    alignItems: "center",
    height: 24,
    borderRadius: 999,
    flexShrink: 0,
  },
  side: {
    width: 24,
    height: 24,
    borderRadius: 999,
    alignItems: "center",
    justifyContent: "center",
  },
});
