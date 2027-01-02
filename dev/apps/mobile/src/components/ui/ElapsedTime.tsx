import type { ReactNode } from "react";
import { StyleSheet } from "react-native";
import { formatElapsed } from "@upriv/shared";
import { useElapsed } from "@upriv/shared/react";
import { useTranslation } from "@/i18n";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";
import { Text } from "./Text";

interface ElapsedTimeProps {
  /** When the work started; `null` shows nothing (queued, or no counter). */
  startedAt: number | null;
  /** `inline`: the time alone, for a vault row or a progress line. `block`: a line under a spinner. */
  layout?: "block" | "inline";
  /** Shown instead until the counter appears (a row's last-accessed text). */
  fallback?: ReactNode;
  /** How much the phone's letter size may enlarge the counter. */
  maxFontSizeMultiplier?: number;
}

/** How long long work has been running, from one second in. Never an estimate. */
export function ElapsedTime({
  startedAt,
  layout = "block",
  fallback = null,
  maxFontSizeMultiplier,
}: ElapsedTimeProps) {
  const { t } = useTranslation();
  const { typography } = useTheme();
  const elapsed = useElapsed(startedAt);
  if (!elapsed?.visible) return fallback;
  const time = formatElapsed(elapsed.elapsedMs);
  const label = t("loading.elapsed", { time });
  return (
    // Keyed apart from `fallback`: Android keeps the spoken label of a text it reuses.
    <Text
      key="elapsed"
      style={[typography.caption, layout === "inline" ? styles.inline : styles.block]}
      numberOfLines={1}
      maxFontSizeMultiplier={maxFontSizeMultiplier}
      accessibilityLabel={label}
    >
      {layout === "inline" ? time : label}
    </Text>
  );
}

const styles = StyleSheet.create({
  block: { textAlign: "center", marginTop: spacing.sm },
  inline: { flexShrink: 0, fontVariant: ["tabular-nums"] },
});
