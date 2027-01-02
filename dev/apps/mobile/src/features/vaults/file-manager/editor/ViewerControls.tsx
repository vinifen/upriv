import { Pressable, StyleSheet } from "react-native";
import { Icon, type IconName } from "@/components/icons";
import { Text } from "@/components/ui/Text";
import { useTranslation } from "@/i18n";
import { useTheme } from "@/theme";

/**
 * A round button of a viewer's controls in the path bar. With `selected` it
 * is a toggle that stays pressed while its mode is on.
 */
export function ViewerButton({
  label,
  icon,
  selected,
  onPress,
}: {
  label: string;
  icon: IconName;
  selected?: boolean;
  onPress: () => void;
}) {
  const { colors } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={selected === undefined ? undefined : { selected }}
      hitSlop={6}
      onPress={onPress}
      style={({ pressed }) => [
        styles.round,
        {
          backgroundColor: selected ? colors.surfaceContainerHighest : "transparent",
          opacity: pressed ? 0.7 : 1,
        },
      ]}
    >
      <Icon name={icon} size={14} color={selected ? colors.onSurface : colors.onSurfaceVariant} />
    </Pressable>
  );
}

/** Zoom − and +, with the percent the viewer shows between them (1 is 100%). */
export function ZoomStepper({
  scale,
  onStep,
}: {
  scale: number;
  onStep: (direction: 1 | -1) => void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  return (
    <>
      <ViewerButton
        label={t("modal.file_manager.zoom.out")}
        icon="minus"
        onPress={() => onStep(-1)}
      />
      <Text
        accessibilityLiveRegion="polite"
        style={[styles.percent, { color: colors.onSurfaceVariant }]}
      >
        {t("modal.file_manager.zoom.value", { percent: String(Math.round(scale * 100)) })}
      </Text>
      <ViewerButton label={t("modal.file_manager.zoom.in")} icon="add" onPress={() => onStep(1)} />
    </>
  );
}

/** Full screen, or back from it. */
export function FullscreenButton({
  fullscreen,
  onToggle,
}: {
  fullscreen: boolean;
  onToggle: () => void;
}) {
  const { t } = useTranslation();
  return (
    <ViewerButton
      label={t(
        fullscreen
          ? "modal.file_manager.viewer.fullscreen_exit"
          : "modal.file_manager.viewer.fullscreen",
      )}
      icon={fullscreen ? "minimize" : "maximize"}
      onPress={onToggle}
    />
  );
}

const styles = StyleSheet.create({
  round: {
    width: 24,
    height: 24,
    borderRadius: 999,
    alignItems: "center",
    justifyContent: "center",
  },
  percent: { fontSize: 12, minWidth: 36, textAlign: "center" },
});
