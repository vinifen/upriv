import { StyleSheet, Text, View } from "react-native";
import { useBackupMoveStep, type BackupMoveStepProps } from "@upriv/shared/react";
import { shownPath } from "@/components/folder-list";
import { Button, ModalFooterActions, Select } from "@/components/ui";
import { useTranslation } from "@/i18n";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";

interface BackupMoveFolderStepProps extends BackupMoveStepProps {
  /** Move `keys` into the folder chosen here. */
  onConfirm: (keys: readonly string[], destDir: string) => void;
  onCancel: () => void;
}

/** Where the chosen backups go: one of the folders of this device's lists, by name. */
export function BackupMoveFolderStep({ onConfirm, onCancel, ...step }: BackupMoveFolderStepProps) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  const { options, path, choose, items } = useBackupMoveStep(step, t);
  const title = t("modal.backup.move_to", { count: String(items.length) });
  return (
    <View style={styles.panel}>
      <Text style={[typography.body, styles.title]}>{title}</Text>
      <View style={styles.target}>
        <Select accessibilityLabel={title} options={options} value={path} onChange={choose} />
        <Text
          style={[typography.mono, styles.path, { color: colors.onSurfaceVariant }]}
          numberOfLines={1}
          ellipsizeMode="head"
        >
          {shownPath(path)}
        </Text>
      </View>
      <ModalFooterActions layout="dialog">
        <Button label={t("action.cancel")} variant="ghost" size="sm" onPress={onCancel} />
        <Button
          label={t("modal.backup.move")}
          variant="primary"
          size="sm"
          disabled={path === ""}
          onPress={() => onConfirm(items, path)}
        />
      </ModalFooterActions>
    </View>
  );
}

const styles = StyleSheet.create({
  panel: { gap: spacing.sm },
  title: { fontWeight: "500" },
  target: { gap: spacing.xs },
  path: { fontSize: 11 },
});
