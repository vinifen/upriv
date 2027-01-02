import { StyleSheet, View } from "react-native";
import type { BackupPanelKind } from "@upriv/shared/react";
import { IconButton } from "@/components/ui";
import { Text } from "@/components/ui/Text";
import { useTranslation } from "@/i18n";
import { useTheme } from "@/theme";
import { radii, spacing } from "@/theme/tokens";

interface BackupSelectionBarProps {
  selectedCount: number;
  /** Some of them are not pinned yet. */
  canPin: boolean;
  pinDisabled: boolean;
  onPin: () => void;
  moveDisabled: boolean;
  exportDisabled: boolean;
  deleteDisabled: boolean;
  /** The panel open for the selection. */
  openPanel: BackupPanelKind | null;
  /** Open this panel for the selection, or close it when it is the open one. */
  onPanel: (kind: BackupPanelKind) => void;
}

/** What to do with the backups chosen in any section. Shown only while some are. */
export function BackupSelectionBar({
  selectedCount,
  canPin,
  pinDisabled,
  onPin,
  moveDisabled,
  exportDisabled,
  deleteDisabled,
  openPanel,
  onPanel,
}: BackupSelectionBarProps) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  const tone = (kind: BackupPanelKind) => (openPanel === kind ? "default" : "muted");

  return (
    <View style={[styles.selectionBar, { backgroundColor: colors.surfaceContainer }]}>
      <Text style={[typography.body, styles.selectedCount]} accessibilityRole="text">
        {t("modal.backup.selected_count", { count: String(selectedCount) })}
      </Text>
      <View style={styles.selectionActions}>
        {canPin ? (
          <IconButton
            label={t("modal.backup.pin_selected")}
            icon="pin"
            size={18}
            disabled={pinDisabled}
            onPress={onPin}
          />
        ) : null}
        <IconButton
          label={t("modal.backup.move_selected")}
          icon="folder"
          size={18}
          tone={tone("move")}
          disabled={moveDisabled}
          onPress={() => onPanel("move")}
        />
        <IconButton
          label={t("modal.backup.export_selected")}
          icon="download"
          size={18}
          tone={tone("export")}
          disabled={exportDisabled}
          onPress={() => onPanel("export")}
        />
        <IconButton
          label={t("modal.backup.delete_selected")}
          icon="trash"
          size={18}
          tone={tone("delete")}
          disabled={deleteDisabled}
          onPress={() => onPanel("delete")}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  selectionBar: {
    minHeight: 48,
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: spacing.sm,
    borderRadius: radii.md,
    paddingLeft: spacing.lg,
    paddingRight: spacing.sm,
    paddingVertical: spacing.xs,
  },
  selectedCount: { flex: 1, minWidth: 0 },
  selectionActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.xs,
  },
});
