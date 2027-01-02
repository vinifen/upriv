import { StyleSheet, View } from "react-native";
import {
  DEFAULT_DELETE_MODE,
  DELETE_MODE_I18N,
  DELETE_MODES,
  type DeleteMode,
} from "@upriv/shared";
import { Text } from "@/components/ui/Text";
import { useTranslation } from "@/i18n";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";
import { PolicyRadioOption } from "./PolicyRadioOption";

interface DeleteModeOptionsProps {
  value: DeleteMode;
  onChange: (mode: DeleteMode) => void;
  /** What each mode is said to do: to a vault or data folder being deleted, or to what a vault lets go of. */
  describes: "vault_delete" | "data_folder_delete" | "setting";
  disabled?: boolean;
  /** The group's name for accessibility. */
  label: string;
}

/**
 * The three modes in their order, with the current choice checked and the
 * default one marked Recommended. No mode needs another step, so choosing one
 * opens nothing.
 */
export function DeleteModeOptions({
  value,
  onChange,
  describes,
  disabled = false,
  label,
}: DeleteModeOptionsProps) {
  const { t } = useTranslation();
  return (
    <View accessibilityRole="radiogroup" accessibilityLabel={label} style={styles.radios}>
      {DELETE_MODES.map((mode) => (
        <PolicyRadioOption
          key={mode}
          value={mode}
          checked={value === mode}
          title={t(DELETE_MODE_I18N[mode].title)}
          badge={mode === DEFAULT_DELETE_MODE ? "recommended" : undefined}
          description={t(
            describes === "setting"
              ? DELETE_MODE_I18N[mode].setting
              : describes === "data_folder_delete"
                ? DELETE_MODE_I18N[mode].dataFolder
                : DELETE_MODE_I18N[mode].description,
          )}
          disabled={disabled}
          onSelect={() => onChange(mode)}
        />
      ))}
    </View>
  );
}

interface DeleteModeChoiceProps {
  value: DeleteMode;
  onChange: (mode: DeleteMode) => void;
  /** Copy tailored to deleting a vault or deleting an entire data folder. */
  describes?: "vault_delete" | "data_folder_delete";
  disabled?: boolean;
}

/** How Delete removes files, with the note on drives that keep old copies. */
export function DeleteModeChoice({
  value,
  onChange,
  describes = "vault_delete",
  disabled = false,
}: DeleteModeChoiceProps) {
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
      <DeleteModeOptions
        value={value}
        onChange={onChange}
        describes={describes}
        disabled={disabled}
        label={heading}
      />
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
