import { useJobStop } from "@upriv/shared/react";
import { ROW_ARM_ATTR } from "@/hooks/useRowArmingDismiss";
import { useTranslation } from "@/i18n";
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
  size?: "sm" | "md";
}

export function JobStopButton({
  stoppingSince,
  stoppable,
  onStop,
  label,
  stoppingLabel,
  size = "md",
}: JobStopButtonProps) {
  const { t } = useTranslation();
  const stopping = stoppingSince !== null;
  const { key, armed, stop } = useJobStop(stoppable && !stopping, onStop);
  return (
    <span {...{ [ROW_ARM_ATTR]: key }} className="inline-flex shrink-0 items-center gap-2">
      {stopping ? <ElapsedTime startedAt={stoppingSince} layout="inline" /> : null}
      <Button
        type="button"
        variant={armed ? "danger" : "secondary"}
        size={size}
        disabled={stopping || !stoppable}
        title={
          armed
            ? t("action.press_again_to_stop")
            : !stopping && !stoppable
              ? t("action.stop_final")
              : undefined
        }
        onClick={stop}
      >
        {stopping
          ? (stoppingLabel ?? t("vault.status.stopping"))
          : armed
            ? t("action.confirm_stop")
            : (label ?? t("action.stop"))}
      </Button>
    </span>
  );
}
