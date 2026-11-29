import type { ReactNode } from "react";
import type { JobProgress, JobProgressCopy } from "@upriv/shared";
import { JobProgressBar } from "@/components/ui";

interface BackupJobProgressProps {
  /** Names the backups when it covers several, or what runs. */
  title?: string;
  /** Names the bar for assistive technology. */
  label: string;
  /** `null` until core first answers `job_status`. */
  progress: JobProgress | null;
  /** When core started it; `null` while it waits its turn (Queued…). */
  startedAt: number | null;
  copy: JobProgressCopy;
  /** Its one action: an export's Stop, a delete's Delete now or Cancel. */
  action?: ReactNode;
  /** A line under the bar. */
  note?: string;
}

/**
 * A job that works on this vault's backups, an export or a delete: how far
 * it got, how long it has run (or that it waits its turn), and its action.
 */
export function BackupJobProgress({
  title,
  label,
  progress,
  startedAt,
  copy,
  action,
  note,
}: BackupJobProgressProps) {
  return (
    <div className="space-y-2">
      {title ? <p className="text-sm font-medium text-on-surface">{title}</p> : null}
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1 space-y-1.5">
          <JobProgressBar progress={progress} startedAt={startedAt} label={label} copy={copy} />
        </div>
        {action ? <span className="shrink-0">{action}</span> : null}
      </div>
      {note ? <p className="text-xs leading-relaxed text-on-surface-variant">{note}</p> : null}
    </div>
  );
}
