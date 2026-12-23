import { useEffect, useState } from "react";
import { ExportFolderField } from "@/components/ExportFolderField";
import { Button } from "@/components/ui";
import type { ExportFolder } from "@/hooks/useExportFolder";
import { useTranslation } from "@/i18n";
import { exportFolderIssue } from "@upriv/shared";

interface BackupExportFolderStepProps {
  folder: ExportFolder;
  /** Under the field's label: the file this export writes there. */
  hint: string;
  /** Names the backups when several go together. */
  title?: string;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * Where this export goes: a folder typed or picked, which waits for Export.
 * With none kept from an earlier export, the field takes the cursor.
 */
export function BackupExportFolderStep({
  folder,
  hint,
  title,
  onConfirm,
  onCancel,
}: BackupExportFolderStepProps) {
  const { t } = useTranslation();
  const missing = exportFolderIssue(folder.path) !== null;
  const ready = !folder.picking && !missing;
  const { fieldRef } = folder;
  const [missingAtFirst] = useState(missing);

  useEffect(() => {
    if (missingAtFirst) fieldRef.current?.focus();
  }, [fieldRef, missingAtFirst]);

  return (
    <form
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        onConfirm();
      }}
    >
      {title ? <p className="text-sm font-medium text-on-surface">{title}</p> : null}
      <ExportFolderField folder={folder} hint={hint} />
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
          {t("action.cancel")}
        </Button>
        <Button type="submit" variant="primary" size="sm" disabled={!ready}>
          {t("modal.backup.export_confirm")}
        </Button>
      </div>
    </form>
  );
}
