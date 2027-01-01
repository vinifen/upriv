import type { BackupsFollowWork } from "@upriv/shared";
import { useElapsed } from "@upriv/shared/react";
import { ElapsedTime, JobStopButton } from "@/components/ui";
import { useTranslation } from "@/i18n";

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
  const slow = useElapsed(work?.askedAt ?? null)?.visible;
  if (!work || !slow) return null;
  const queued = work.stop === "cancel";
  return (
    <div
      className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-on-surface-variant"
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <p className="min-w-0 break-words" role="status">
        {t(queued ? "vault.backups_follow.queued" : "vault.backups_follow.moving")}
      </p>
      <ElapsedTime startedAt={work.stoppingSince ? null : work.startedAt} layout="inline" />
      <JobStopButton
        size="sm"
        cancel={queued}
        stoppingSince={work.stoppingSince}
        stoppable={work.stop !== "final"}
        onStop={onStop}
      />
    </div>
  );
}
