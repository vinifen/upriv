import { ExportFolderField } from "@/components/ExportFolderField";
import { Button, SwitchRow } from "@/components/ui";
import type { ExportFolder } from "@/hooks/useExportFolder";
import { useTranslation } from "@/i18n";
import { exportFolderIssue } from "@upriv/shared";

interface BackupExportFolderStepProps {
  folder: ExportFolder;
  /** Under the field's label: the file this export writes there. */
  hint: string;
  /** Names the backups when several go together. */
  title?: string;
  /** Keep folder lists: each backup takes the vault's lists. Off when the step opens. */
  folderLists: boolean;
  onFolderListsChange: (folderLists: boolean) => void;
  onConfirm: () => void;
  onCancel: () => void;
  onPicked: (folder: string) => void;
}

/** Where this export goes. A folder from the picker starts it; a kept or typed one waits. */
export function BackupExportFolderStep({
  folder,
  hint,
  title,
  folderLists,
  onFolderListsChange,
  onConfirm,
  onCancel,
  onPicked,
}: BackupExportFolderStepProps) {
  const { t } = useTranslation();
  const ready = !folder.picking && exportFolderIssue(folder.path) === null;

  return (
    <form
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        onConfirm();
      }}
    >
      {title ? <p className="text-sm font-medium text-on-surface">{title}</p> : null}
      <ExportFolderField folder={folder} hint={hint} onPicked={onPicked} />
      <SwitchRow
        checked={folderLists}
        label={t("modal.backup.export_folder_lists")}
        hint={t("modal.backup.export_folder_lists_hint")}
        onChange={onFolderListsChange}
      />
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
