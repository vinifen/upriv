import { StyleSheet, View } from "react-native";
import { useTranslation } from "@/i18n";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";
import { ElapsedTime } from "./ElapsedTime";
import { Text } from "./Text";

interface JobStepLineProps {
  /** What the job does now, already translated. */
  text: string;
  /** When core started the job; `null` while it waits for its turn (Queued…). */
  startedAt: number | null;
}

/** What a running job does now and how long it has run, or Queued while it waits. */
export function JobStepLine({ text, startedAt }: JobStepLineProps) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  return (
    <View style={styles.line} accessibilityLiveRegion="polite">
      <Text style={[typography.body, styles.text, { color: colors.onSurface }]}>
        {startedAt === null ? t("vault.status.queued") : text}
      </Text>
      <ElapsedTime startedAt={startedAt} layout="inline" />
    </View>
  );
}

const styles = StyleSheet.create({
  line: { flexDirection: "row", alignItems: "baseline", gap: spacing.md },
  text: { flex: 1 },
});
