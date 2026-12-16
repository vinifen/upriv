import { useJobStop } from "@upriv/shared/react";
import { StyleSheet, View } from "react-native";
import { claimRowArmTouch } from "@/hooks/useRowArmingDismiss";
import { useTranslation } from "@/i18n";
import { spacing } from "@/theme/tokens";
import { Button } from "./Button";
import { ElapsedTime } from "./ElapsedTime";

interface JobStopButtonProps {
  /** When Stop was asked for; the button then says Stopping… and counts. */
  stoppingSince: number | null;
  /** False in the step the job cannot stop: the button is disabled and says why. */
  stoppable: boolean;
  onStop: () => void;
  /** Defaults to Stop / Stopping…. */
  label?: string;
  stoppingLabel?: string;
  hitSlop?: number;
  size?: "xs" | "sm" | "md";
}

export function JobStopButton({
  stoppingSince,
  stoppable,
  onStop,
  label,
  stoppingLabel,
  hitSlop,
  size = "md",
}: JobStopButtonProps) {
  const { t } = useTranslation();
  const stopping = stoppingSince !== null;
  const { key, armed, stop } = useJobStop(stoppable && !stopping, onStop);
  return (
    <View style={styles.row} onTouchStart={() => claimRowArmTouch(key)}>
      {stopping ? <ElapsedTime startedAt={stoppingSince} layout="inline" /> : null}
      <Button
        variant={armed ? "danger" : "secondary"}
        size={size}
        hitSlop={hitSlop}
        label={
          stopping
            ? (stoppingLabel ?? t("vault.status.stopping"))
            : armed
              ? t("action.confirm_stop")
              : (label ?? t("action.stop"))
        }
        disabled={stopping || !stoppable}
        busy={stopping}
        accessibilityHint={
          armed
            ? t("action.press_again_to_stop")
            : !stopping && !stoppable
              ? t("action.stop_final")
              : undefined
        }
        onPress={stop}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
});
