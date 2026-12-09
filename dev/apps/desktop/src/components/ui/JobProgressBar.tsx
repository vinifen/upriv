import { useRef } from "react";
import {
  jobProgressLine,
  jobProgressPercent,
  type JobProgress,
  type JobProgressCopy,
  type JobProgressStage,
} from "@upriv/shared";
import { useTranslation } from "@/i18n";
import { JobStepLine } from "./JobStepLine";

interface JobProgressBarProps {
  /** `null` until core first answers `job_status`. */
  progress: JobProgress | null;
  /** When core started the job; `null` while it waits for its turn (Queued…). */
  startedAt: number | null;
  /** Names the bar for assistive technology. */
  label: string;
  copy: JobProgressCopy;
  /**
   * Ordered steps of a multi-step job: maps each step onto one monotonic
   * 0..100 bar so moving from one step to the next never pulls the bar back.
   */
  stages?: readonly JobProgressStage[];
}

/**
 * How far a running job got: a bar, then a line with the bytes done of the
 * total (or the step name) and how long it has run.
 */
export function JobProgressBar({ progress, startedAt, label, copy, stages }: JobProgressBarProps) {
  const { t } = useTranslation();
  const rawPercent = jobProgressPercent(progress, stages);
  const highWaterRef = useRef<{
    startedAt: number | null;
    stages: readonly JobProgressStage[] | undefined;
    max: number;
  }>({ startedAt, stages, max: 0 });
  if (highWaterRef.current.startedAt !== startedAt || highWaterRef.current.stages !== stages) {
    highWaterRef.current = { startedAt, stages, max: 0 };
  }
  const percent =
    stages && rawPercent !== null
      ? (highWaterRef.current.max = Math.max(highWaterRef.current.max, rawPercent))
      : rawPercent;
  const line = jobProgressLine(progress, copy);

  return (
    <>
      <div
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent ?? undefined}
        className="h-2 overflow-hidden rounded-full bg-surface-container-highest"
      >
        {percent === null ? (
          <div
            key="indeterminate"
            className="job-progress-indeterminate h-full w-1/3 rounded-full bg-accent/70"
          />
        ) : (
          <div
            key="determinate"
            className="h-full rounded-full bg-accent transition-[width] duration-500"
            style={{ width: `${percent}%` }}
          />
        )}
      </div>
      <JobStepLine text={t(line.key, line.params)} startedAt={startedAt} />
    </>
  );
}
