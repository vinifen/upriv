import { StyleSheet, View } from "react-native";
import type { BackupsFollowWork } from "@upriv/shared";
import { useElapsed } from "@upriv/shared/react";
import { ElapsedTime, JobStopButton } from "@/components/ui";
import { Text } from "@/components/ui/Text";
import { useTranslation } from "@/i18n";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";

interface VaultBackupsFollowLineProps {
  work: BackupsFollowWork | undefined;
  onStop: () => void;
}

/**
 * While a renamed vault's folders of backups outside the data folder take its
 * new name: the vault opens and closes meanwhile, so this is a line of the row
 * beside its status, with the time and Stop.
 */
export function VaultBackupsFollowLine({ work, onStop }: VaultBackupsFollowLineProps) {
  const { t } = useTranslation();
  const { typography } = useTheme();
  const slow = useElapsed(work?.askedAt ?? null)?.visible;
  if (!work || !slow) return null;
  const queued = work.stop === "cancel";
  return (
    // A tap here acts on the move, never on the row.
    <View style={styles.line} onStartShouldSetResponder={() => true}>
      <Text accessibilityLiveRegion="polite" style={[typography.caption, styles.text]}>
        {t(queued ? "vault.backups_follow.queued" : "vault.backups_follow.moving")}
      </Text>
      <ElapsedTime startedAt={work.stoppingSince ? null : work.startedAt} layout="inline" />
      <JobStopButton
        size="sm"
        cancel={queued}
        stoppingSince={work.stoppingSince}
        stoppable={work.stop !== "final"}
        onStop={onStop}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  line: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: spacing.sm },
  text: { flexShrink: 1 },
});
