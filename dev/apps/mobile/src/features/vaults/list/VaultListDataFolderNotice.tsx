import { StyleSheet, View } from "react-native";
import { choiceNameLabel, dataFolderNoticeOffer, dataFolderNoticeText } from "@upriv/shared";
import { useDataFolderNotice } from "@upriv/shared/react";
import { Button } from "@/components/ui";
import { Text } from "@/components/ui/Text";
import { useTranslation } from "@/i18n";
import { useTheme } from "@/theme";
import { radii, spacing } from "@/theme/tokens";

/**
 * Another data folder than last time is open, or one that was away is back:
 * the two hold different vaults, so the list says which one it shows and
 * offers the other, until the person closes the notice.
 */
export function VaultListDataFolderNotice() {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  const { notice, opening, open, dismiss } = useDataFolderNotice();
  if (!notice) return null;
  const offer = dataFolderNoticeOffer(notice);
  return (
    <View
      style={[
        styles.notice,
        { borderColor: colors.outlineVariant, backgroundColor: colors.surfaceContainer },
      ]}
    >
      <Text accessibilityRole="alert" style={[typography.body, { color: colors.onSurface }]}>
        {dataFolderNoticeText(notice, t)}
      </Text>
      <View style={styles.actions}>
        <Button label={t("action.close")} variant="ghost" size="sm" onPress={dismiss} />
        {offer ? (
          <Button
            label={t("modal.data_folder.open_choice", { choice: choiceNameLabel(offer, t) })}
            variant="secondary"
            size="sm"
            disabled={opening}
            onPress={open}
          />
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  notice: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.md,
    gap: spacing.sm,
    marginBottom: spacing.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  actions: { flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: spacing.sm },
});
