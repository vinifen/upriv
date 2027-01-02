import { StyleSheet, View } from "react-native";
import { dataFolderTooNew, type VaultGroupsUnavailable } from "@upriv/shared";
import { Text } from "@/components/ui/Text";
import { useTranslation } from "@/i18n";
import { useTooNew } from "@/platform/services";
import { useTheme } from "@/theme";
import { radii, spacing } from "@/theme/tokens";

interface VaultListNoticesProps {
  /** Why the groups did not load, from the list. */
  groupsUnavailable: VaultGroupsUnavailable | null;
  /** Some vault is not in the list, because its drive was mounted without the letters of its name. */
  lettersLost: boolean;
}

/**
 * What the list says above its rows: that a newer Upriv wrote files of the
 * data folder in use, that its groups are among them, and that some vaults are
 * not listed.
 */
export function VaultListNotices({ groupsUnavailable, lettersLost }: VaultListNoticesProps) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  const files = useTooNew();
  const banner = dataFolderTooNew(files);
  const groupsLine = groupsUnavailable === "too_new";
  if (!banner && !groupsLine && !lettersLost) return null;
  const notice = [styles.notice, { borderColor: colors.outlineVariant }];
  const text = [typography.caption, { color: colors.onSurface }];
  return (
    <View style={styles.stack}>
      {banner ? (
        <View style={notice}>
          <Text accessibilityRole="alert" style={text}>
            {t("vault.list.too_new_banner")}
          </Text>
        </View>
      ) : null}
      {lettersLost ? (
        <View style={notice}>
          <Text style={text}>{t("vault.list.letters_lost")}</Text>
        </View>
      ) : null}
      {groupsLine ? (
        <View style={notice}>
          <Text style={text}>{t("vault.group.too_new")}</Text>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  stack: { gap: spacing.sm, marginBottom: spacing.md },
  notice: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
});
