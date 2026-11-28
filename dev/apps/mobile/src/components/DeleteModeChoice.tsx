import { StyleSheet, Text, View } from "react-native";
import { DELETE_MODE_I18N, DELETE_MODES, type DeleteMode } from "@upriv/shared";
import { PolicyRadioOption } from "@/components/settings";
import { useTranslation } from "@/i18n";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";

interface DeleteModeChoiceProps {
  value: DeleteMode;
  onChange: (mode: DeleteMode) => void;
  disabled?: boolean;
}

/**
 * How a delete removes its files, for a vault and for backups alike: the
 * three modes, the recommended one first, and the note on drives that keep
 * old copies. No mode needs another step, so choosing one opens nothing.
 */
export function DeleteModeChoice({ value, onChange, disabled = false }: DeleteModeChoiceProps) {
  const { t } = useTranslation();
  const { typography, colors } = useTheme();
  const heading = t("modal.delete_mode.heading");
  return (
    <View style={styles.block}>
      <Text
        accessibilityRole="header"
        style={[typography.body, { color: colors.onSurface, fontWeight: "500" }]}
      >
        {heading}
      </Text>
      <View accessibilityRole="radiogroup" accessibilityLabel={heading} style={styles.radios}>
        {DELETE_MODES.map((mode) => (
          <PolicyRadioOption
            key={mode}
            value={mode}
            checked={value === mode}
            title={t(DELETE_MODE_I18N[mode].title)}
            description={t(DELETE_MODE_I18N[mode].description)}
            badge={mode === "keys" ? "recommended" : undefined}
            disabled={disabled}
            onSelect={() => onChange(mode)}
          />
        ))}
      </View>
      <Text style={[typography.caption, { color: colors.onSurfaceVariant }]}>
        {t("modal.delete_mode.note")}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  block: { gap: spacing.sm },
  radios: { gap: spacing.sm },
});
