import { Text } from "react-native";
import { PASSWORD_WEAKNESS_I18N_KEYS, type PasswordWeakness } from "@upriv/shared";
import { useTranslation } from "@/i18n";
import { useTheme } from "@/theme";

/**
 * Under a new password, one line for each thing wrong with it or easy to get
 * wrong. It never blocks.
 */
export function PasswordWeaknessNotice({
  weaknesses,
}: {
  weaknesses: readonly PasswordWeakness[];
}) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  return weaknesses.map((weakness) => (
    <Text
      key={weakness}
      accessibilityLiveRegion="polite"
      style={[typography.caption, { color: colors.onErrorContainer }]}
    >
      {t(PASSWORD_WEAKNESS_I18N_KEYS[weakness])}
    </Text>
  ));
}
