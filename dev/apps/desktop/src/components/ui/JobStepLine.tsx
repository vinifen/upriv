import { useTranslation } from "@/i18n";
import { ElapsedTime } from "./ElapsedTime";

interface JobStepLineProps {
  /** What the job does now, already translated. */
  text: string;
  /** When core started the job; `null` while it waits for its turn (Queued…). */
  startedAt: number | null;
}

/** What a running job does now and how long it has run, or Queued while it waits. */
export function JobStepLine({ text, startedAt }: JobStepLineProps) {
  const { t } = useTranslation();
  return (
    <p className="flex items-baseline justify-between gap-3 text-sm text-on-surface" role="status">
      <span className="min-w-0">{startedAt === null ? t("vault.status.queued") : text}</span>
      <ElapsedTime startedAt={startedAt} layout="inline" />
    </p>
  );
}
