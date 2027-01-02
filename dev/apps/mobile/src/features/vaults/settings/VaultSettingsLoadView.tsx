import { StyleSheet, View } from "react-native";
import type { VaultSettingsLoad } from "@upriv/shared/react";
import { Button, ContentSkeleton } from "@/components/ui";
import { Text } from "@/components/ui/Text";
import { useTranslation } from "@/i18n";
import { mobileErrorI18nKey } from "@/lib/errorMessages";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";

/** What a settings screen shows while it has no settings: that they load, or why they did not. */
export function VaultSettingsLoadView({ load }: { load: VaultSettingsLoad }) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  if (!load.timedOut && load.error === null) {
    return <ContentSkeleton label={t("modal.info.loading")} />;
  }
  return (
    <View style={styles.failed}>
      <Text style={[typography.body, { color: colors.onErrorContainer }]} accessibilityRole="alert">
        {t(load.timedOut ? "loading.timed_out" : mobileErrorI18nKey(load.error))}
      </Text>
      <Button label={t("action.retry")} variant="primary" onPress={load.retry} />
    </View>
  );
}

const styles = StyleSheet.create({
  failed: {
    gap: spacing.md,
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: spacing.xl,
    minHeight: 160,
  },
});
