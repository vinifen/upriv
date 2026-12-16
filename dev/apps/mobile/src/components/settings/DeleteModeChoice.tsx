import { StyleSheet, Text, View } from "react-native";
import { DELETE_MODE_I18N, DELETE_MODES, deleteModeBadges, type DeleteMode } from "@upriv/shared";
import { useTranslation } from "@/i18n";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";
import { PolicyRadioOption } from "./PolicyRadioOption";

interface DeleteModeOptionsProps {
  value: DeleteMode;
  onChange: (mode: DeleteMode) => void;
  /** What each mode is said to do: to a vault or data folder being deleted, or to what a vault lets go of. */
  describes: "vault_delete" | "data_folder_delete" | "setting";
  /** The vault's Overwriting setting, which wears In use. */
  inUse?: DeleteMode;
  disabled?: boolean;
  /** The group's name for accessibility. */
  label: string;
}

/**
 * The three modes in their order, each with the badges it wears wherever they
 * show. No mode needs another step, so choosing one opens nothing.
 */
export function DeleteModeOptions({
  value,
  onChange,
  describes,
  inUse,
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
          description={t(
            describes === "setting"
              ? DELETE_MODE_I18N[mode].setting
              : describes === "data_folder_delete"
                ? DELETE_MODE_I18N[mode].dataFolder
                : DELETE_MODE_I18N[mode].description,
          )}
          badge={deleteModeBadges(mode, inUse)}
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
  /** The vault's Overwriting setting, which wears In use. */
  inUse?: DeleteMode;
  /** Copy tailored to deleting a vault or deleting an entire data folder. */
  describes?: "vault_delete" | "data_folder_delete";
  disabled?: boolean;
}

/** How Delete removes files, with the note on drives that keep old copies. */
export function DeleteModeChoice({
  value,
  onChange,
  inUse,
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
        inUse={inUse}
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
