import { StyleSheet, Text, View } from "react-native";
import { dataFolderTooNew, type VaultGroupsUnavailable } from "@upriv/shared";
import { useTranslation } from "@/i18n";
import { useTooNew } from "@/platform/services";
import { useTheme } from "@/theme";
import { radii, spacing } from "@/theme/tokens";

interface VaultListTooNewNoticesProps {
  /** Why the groups did not load, from the list. */
  groupsUnavailable: VaultGroupsUnavailable | null;
}

/**
 * What a newer Upriv wrote into the data folder in use: the banner while
 * core's set holds any of its files, and the groups' line where the groups go
 * while a newer Upriv wrote them.
 */
export function VaultListTooNewNotices({ groupsUnavailable }: VaultListTooNewNoticesProps) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  const files = useTooNew();
  const banner = dataFolderTooNew(files);
  const groupsLine = groupsUnavailable === "too_new";
  if (!banner && !groupsLine) return null;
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
