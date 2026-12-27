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
  /** Cancel a waiting request before it reaches core. */
  cancel?: boolean;
  /** Defaults to Stop / Stopping…. */
  label?: string;
  stoppingLabel?: string;
  size?: "sm" | "md";
}

export function JobStopButton({
  stoppingSince,
  stoppable,
  onStop,
  cancel = false,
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
            ? t(cancel ? "action.press_again_to_cancel" : "action.press_again_to_stop")
            : !stopping && !stoppable
              ? t("action.stop_final")
              : undefined
        }
        onClick={stop}
      >
        {stopping
          ? (stoppingLabel ?? t("vault.status.stopping"))
          : armed
            ? t(cancel ? "action.confirm_cancel" : "action.confirm_stop")
            : (label ?? t(cancel ? "action.cancel" : "action.stop"))}
      </Button>
    </span>
  );
}
