import { useState, type ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import {
  BACKUP_DELETE_STATE_I18N,
  backupNameMaxChars,
  fitBackupName,
  formatBytes,
  formatIsoDate,
  type BackupNameRoom,
  type QueuedBackupState,
  type VaultBackupEntry,
} from "@upriv/shared";
import type { BackupPanelKind } from "@upriv/shared/react";
import { useRevealFolder } from "@/components/RevealPathButton";
import { ThemedInput } from "@/components/settings";
import {
  Button,
  Checkbox,
  DropdownMenu,
  IconButton,
  ModalFooterActions,
  type DropdownMenuItem,
} from "@/components/ui";
import { RevealedView } from "@/components/ui/RevealScrollView";
import { Text } from "@/components/ui/Text";
import { useTranslation } from "@/i18n";
import { useTheme } from "@/theme";
import { colorAlpha, radii, spacing } from "@/theme/tokens";

/** What works on a backup now, for the list that owns it. */
export type BackupWork = "export" | "move";

interface BackupRowProps {
  entry: VaultBackupEntry;
  checked: boolean;
  /** A panel acts on the selection, which stays as it is meanwhile. */
  selectionLocked: boolean;
  /** Omitted when the list has a single entry: no checkbox. */
  onToggleSelected?: () => void;
  /** The running export or move of this backup: nothing else changes it until that ends. */
  work: BackupWork | null;
  /** A delete in the queue covers this backup: it is deleting or waits, and nothing else touches it. */
  queued: QueuedBackupState | null;
  /** A pin, a rename, or a forget is running. */
  busy: boolean;
  /** Deleting backups is allowed now. */
  deleteAllowed: boolean;
  /** Its folder answers, so Open folder can show it. */
  folderAnswers: boolean;
  /** A folder of this device's lists can take it; without one, Move is disabled. */
  movable: boolean;
  /** The panel open for this backup. */
  openPanel: BackupPanelKind | null;
  /** Open this panel for this backup, or close it when it is the open one. */
  onPanel: (kind: BackupPanelKind) => void;
  /** Under the row: its panel, or its running export or move. */
  panel: ReactNode;
  onCreateVault?: () => void;
  /** Absent for a pinned backup. */
  onPin?: () => void;
}

/**
 * One backup on one line, its name truncated: the pin that keeps a rotating
 * one, then its other actions in one ⋯ menu (Create vault, Rename, Move,
 * Export, Open folder, Delete), always last. Open folder opens the folder the
 * zip is in: the Files app would open the zip itself in a viewer.
 */
export function BackupRow({
  entry,
  checked,
  selectionLocked,
  onToggleSelected,
  work,
  queued,
  busy,
  deleteAllowed,
  folderAnswers,
  movable,
  openPanel,
  onPanel,
  panel,
  onCreateVault,
  onPin,
}: BackupRowProps) {
  const { dateFormat, t } = useTranslation();
  const { colors, typography } = useTheme();
  const reveal = useRevealFolder();
  const title = entry.name || entry.fileName;
  const folder = folderAnswers
    ? reveal.locate(entry.path.slice(0, entry.path.lastIndexOf("/")))
    : null;
  const deleting = queued !== null;
  const held = busy || work !== null || deleting;
  const titleStyle = entry.name
    ? [typography.body, { fontWeight: "500" as const }]
    : typography.mono;
  const items: DropdownMenuItem[] = [
    ...(onCreateVault
      ? [
          {
            id: "create",
            icon: "add" as const,
            label: t("action.create_vault_from_backup"),
            disabled: busy || deleting || work === "move",
            onSelect: onCreateVault,
          },
        ]
      : []),
    {
      id: "rename",
      icon: "pencil",
      label: t("modal.backup.rename"),
      checked: openPanel === "rename",
      disabled: held,
      onSelect: () => onPanel("rename"),
    },
    {
      id: "move",
      icon: "folder",
      label: t("modal.backup.move"),
      checked: openPanel === "move",
      disabled: held || !movable,
      onSelect: () => onPanel("move"),
    },
    {
      id: "export",
      icon: "download",
      label: t("modal.backup.export"),
      checked: openPanel === "export",
      disabled: held,
      onSelect: () => onPanel("export"),
    },
    ...(folder
      ? [
          {
            id: "open",
            icon: "file-manager" as const,
            label: t("action.open_folder"),
            onSelect: () => reveal.open(folder),
          },
        ]
      : []),
    {
      id: "delete",
      icon: "trash",
      label: t("action.delete"),
      danger: true,
      more: true,
      checked: openPanel === "delete",
      disabled: held || !deleteAllowed,
      onSelect: () => onPanel("delete"),
    },
  ];

  return (
    <View
      style={[
        styles.row,
        {
          backgroundColor: colors.surfaceContainerHigh,
          borderColor: checked ? colorAlpha(colors.accent, 0.4) : "transparent",
        },
      ]}
    >
      <View style={[styles.rowMain, { opacity: deleting ? 0.6 : 1 }]}>
        <View style={styles.rowHead}>
          {onToggleSelected ? (
            <Checkbox
              checked={checked}
              disabled={selectionLocked || deleting}
              onChange={onToggleSelected}
              label={title}
            />
          ) : null}
          <Pressable
            style={styles.rowCopy}
            onPress={onToggleSelected}
            disabled={selectionLocked || deleting || !onToggleSelected}
          >
            <Text
              style={[titleStyle, { color: colors.onSurface }]}
              numberOfLines={1}
              ellipsizeMode="middle"
            >
              {title}
            </Text>
            <Text style={typography.caption}>
              {formatIsoDate(entry.createdAt, dateFormat)}
              <Text> · </Text>
              <Text style={typography.mono}>{formatBytes(entry.sizeBytes)}</Text>
              {entry.vaultId ? (
                <>
                  <Text> · </Text>
                  <Text style={typography.mono}>{entry.vaultId}</Text>
                </>
              ) : null}
            </Text>
            {entry.weakerUnlock ? (
              <Text style={[typography.caption, { color: colors.vaultStatusRecovery }]}>
                {t("modal.backup.weaker_unlock")}
              </Text>
            ) : entry.strongerUnlock ? (
              <Text style={typography.caption}>{t("modal.backup.stronger_unlock")}</Text>
            ) : null}
            {entry.differentPassword ? (
              <Text style={typography.caption}>{t("modal.backup.different_password")}</Text>
            ) : null}
            {entry.onRecord ? null : (
              <Text style={typography.caption}>{t("modal.backup.not_on_record")}</Text>
            )}
            {queued ? (
              <Text style={typography.caption}>{t(BACKUP_DELETE_STATE_I18N[queued])}</Text>
            ) : null}
          </Pressable>
        </View>
        <View style={styles.rowActions}>
          {onPin ? (
            <IconButton
              label={t("modal.backup.pin")}
              icon="pin"
              size={18}
              disabled={held}
              onPress={onPin}
            />
          ) : null}
          <DropdownMenu
            label={title}
            align="right"
            minWidth={220}
            trigger={
              <IconButton
                label={t("action.row_options", { name: title })}
                icon="more-horizontal"
                size={18}
                tone="muted"
              />
            }
            items={items}
          />
        </View>
      </View>
      {reveal.toast}
      {panel ? <RevealedView style={styles.rowPanel}>{panel}</RevealedView> : null}
    </View>
  );
}

/**
 * A backup's name: naming it pins it, an empty name takes the name away. The
 * field stops taking characters where the name would not fit its file name
 * (`fitBackupName`).
 */
export function BackupRenameEditor({
  initial,
  room,
  busy,
  onSave,
  onCancel,
}: {
  initial: string;
  room: BackupNameRoom | null;
  busy: boolean;
  onSave: (name: string) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const { typography } = useTheme();
  const [name, setName] = useState(initial);
  const unchanged = name.trim() === initial;
  const canSave = !unchanged && !busy;
  const max = backupNameMaxChars(room);
  return (
    <View style={styles.renameEditor}>
      <ThemedInput
        value={name}
        autoFocus
        accessibilityLabel={t("modal.backup.rename_label")}
        placeholder={t("modal.backup.rename_label")}
        onChangeText={(text) => setName(fitBackupName(name, text, room))}
        onSubmitEditing={() => {
          if (canSave) onSave(name);
        }}
      />
      <Text style={typography.caption}>
        {max > 0
          ? t("modal.backup.rename_hint", { max: String(max) })
          : t("modal.backup.rename_no_room")}
      </Text>
      <ModalFooterActions layout="dialog">
        <Button label={t("action.cancel")} variant="ghost" size="sm" onPress={onCancel} />
        <Button
          label={t("modal.backup.rename_save")}
          variant="secondary"
          size="sm"
          disabled={!canSave}
          onPress={() => onSave(name)}
        />
      </ModalFooterActions>
    </View>
  );
}

const styles = StyleSheet.create({
  renameEditor: { gap: spacing.sm },
  row: {
    borderRadius: radii.md,
    borderWidth: 1,
  },
  rowMain: {
    minHeight: 56,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
    paddingVertical: spacing.md,
    paddingLeft: spacing.lg,
    paddingRight: spacing.sm,
  },
  rowHead: {
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
  },
  rowPanel: {
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.md,
  },
  rowCopy: { flex: 1, minWidth: 0, gap: spacing.xs },
  rowActions: {
    flexDirection: "row",
    alignItems: "center",
    flexShrink: 0,
    gap: spacing.xs,
    marginLeft: "auto",
  },
});
