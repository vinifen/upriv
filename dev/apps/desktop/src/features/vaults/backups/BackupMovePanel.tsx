import { Button, PathLine, Select } from "@/components/ui";
import { useTranslation } from "@/i18n";
import { useBackupMoveStep, type BackupMoveStepProps } from "@upriv/shared/react";

interface BackupMoveFolderStepProps extends BackupMoveStepProps {
  /** Move `keys` into the folder chosen here. */
  onConfirm: (keys: readonly string[], destDir: string) => void;
  onCancel: () => void;
}

/** Where the chosen backups go: one of the folders of this device's lists, by name. */
export function BackupMoveFolderStep({ onConfirm, onCancel, ...step }: BackupMoveFolderStepProps) {
  const { t } = useTranslation();
  const { options, path, choose, items } = useBackupMoveStep(step, t);
  const title = t("modal.backup.move_to", { count: String(items.length) });
  return (
    <div className="space-y-3">
      <p className="text-sm font-medium text-on-surface">{title}</p>
      <div className="grid min-w-0 gap-1">
        <Select aria-label={title} options={options} value={path} onChange={choose} />
        <PathLine path={path} className="min-w-0 font-mono text-[11px] text-on-surface-variant" />
      </div>
      <div className="flex justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={onCancel}>
          {t("action.cancel")}
        </Button>
        <Button
          variant="primary"
          size="sm"
          disabled={path === ""}
          onClick={() => onConfirm(items, path)}
        >
          {t("modal.backup.move")}
        </Button>
      </div>
    </div>
  );
}
