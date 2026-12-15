import { StyleSheet, Text, View } from "react-native";
import { exportFolderIssue } from "@upriv/shared";
import { ExportFolderField } from "@/components/ExportFolderField";
import { SwitchRow } from "@/components/settings";
import { Button, ModalFooterActions } from "@/components/ui";
import type { ExportFolder } from "@/hooks/useExportFolder";
import { useTranslation } from "@/i18n";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";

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

/** Where this export goes. A folder from the picker starts it; a kept one waits. */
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
  const { typography } = useTheme();
  const ready = !folder.picking && exportFolderIssue(folder.path) === null;

  return (
    <View style={styles.panel}>
      {title ? <Text style={[typography.body, styles.title]}>{title}</Text> : null}
      <ExportFolderField folder={folder} hint={hint} onPicked={onPicked} />
      <SwitchRow
        label={t("modal.backup.export_folder_lists")}
        hint={t("modal.backup.export_folder_lists_hint")}
        value={folderLists}
        onValueChange={onFolderListsChange}
      />
      <ModalFooterActions layout="dialog">
        <Button label={t("action.cancel")} variant="ghost" size="sm" onPress={onCancel} />
        <Button
          label={t("modal.backup.export_confirm")}
          variant="primary"
          size="sm"
          disabled={!ready}
          onPress={onConfirm}
        />
      </ModalFooterActions>
    </View>
  );
}

const styles = StyleSheet.create({
  panel: { gap: spacing.sm },
  title: { fontWeight: "500" },
});
