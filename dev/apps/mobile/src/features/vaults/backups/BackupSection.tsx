import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import {
  BACKUP_DELETE_STATE_I18N,
  accountMarker,
  deviceName,
  formatBytes,
  type BackupListSection,
  type BackupSectionSelection,
  type QueuedBackupState,
  type VaultBackupDeleting,
  type VaultBackupEntry,
} from "@upriv/shared";
import { useDeviceRegistry } from "@upriv/shared/react";
import { ListBadge, shownPath } from "@/components/folder-list";
import { Icon } from "@/components/icons";
import { RevealPathButton } from "@/components/RevealPathButton";
import { SettingsAccordionSection } from "@/components/settings";
import { Button, Checkbox, ContentSkeleton, ModalFooterActions } from "@/components/ui";
import { Text } from "@/components/ui/Text";
import { useTranslation } from "@/i18n";
import { mobileErrorI18nKey } from "@/lib/errorMessages";
import { useTheme } from "@/theme";
import { colorAlpha, radii, spacing } from "@/theme/tokens";

interface BackupSectionProps {
  section: BackupListSection;
  /** What the window calls its folder (`backupFolderTitles`). */
  title: string;
  selection: BackupSectionSelection;
  /** Absent while there is a single backup: row actions cover it. */
  onToggleSection?: () => void;
  /** A panel acts on the selection, which stays as it is meanwhile. */
  selectionLocked: boolean;
  /** The backups a delete in the queue covers, running or waiting. */
  covered: ReadonlyMap<string, QueuedBackupState>;
  /** A pin, a rename, or a forget is running. */
  busy: boolean;
  renderRow: (entry: VaultBackupEntry) => ReactNode;
  /** Ask this folder again. */
  onRetry: () => void;
  /** Stop listing this folder, which cannot be reached. */
  onForget: () => void;
}

/**
 * Every backup in one folder, as a collapsible card like the settings
 * sections: the pinned ones, then the rotating ones, then the zips whose
 * delete started there. Its box selects or clears every backup in the folder
 * that no delete covers. The folder answers on its own: until then a skeleton
 * holds the place of its backups, and one that fails says why, with Retry. A
 * folder Upriv no longer writes to is greyed.
 */
export function BackupSection({
  section,
  title,
  selection,
  onToggleSection,
  selectionLocked,
  covered,
  busy,
  renderRow,
  onRetry,
  onForget,
}: BackupSectionProps) {
  const { t } = useTranslation();
  const deviceRegistry = useDeviceRegistry();
  const { colors, typography } = useTheme();
  const { status, error, device, path } = section;
  const marker = device ? accountMarker(device.system, path) : null;
  const problem =
    error !== null
      ? t(mobileErrorI18nKey(error, "modal.backup.folder.load_failed"))
      : status !== null && status !== "ok"
        ? [
            t(`folder_list.status.${status}`),
            ...(marker
              ? [
                  t(marker === "media" ? "folder_list.media_hint" : "folder_list.home_hint"),
                  t("folder_list.retry_original"),
                ]
              : []),
          ].join(" ")
        : null;
  return (
    <SettingsAccordionSection
      title={title}
      titleBadge={section.inUse ? <ListBadge kind="in_use" /> : null}
      defaultOpen
      aside={
        <>
          {section.answers || section.keys.length > 0 ? (
            <Text style={[typography.caption, { color: colors.onSurfaceVariant }]}>
              {section.keys.length}
            </Text>
          ) : null}
          {onToggleSection ? (
            <Checkbox
              checked={selection === "all"}
              indeterminate={selection === "some"}
              disabled={selectionLocked}
              onChange={onToggleSection}
              label={t("modal.backup.select_section", { section: title })}
            />
          ) : null}
        </>
      }
    >
      <View style={styles.folderRow}>
        <Text
          style={[typography.mono, styles.folderPath, { color: colors.onSurfaceVariant }]}
          numberOfLines={1}
          ellipsizeMode="head"
        >
          {shownPath(path)}
        </Text>
        {section.answers ? <RevealPathButton path={path} /> : null}
      </View>
      {device ? (
        <Text style={typography.caption}>
          {t("modal.backup.folder.written_by", {
            device: deviceName(device.id, device.system, deviceRegistry, t),
          })}
        </Text>
      ) : null}
      {section.notInUse ? (
        <Text style={typography.caption}>{t("modal.backup.folder.not_in_use")}</Text>
      ) : null}
      {section.tooNewCount > 0 ? (
        <Text style={typography.caption}>
          {section.tooNewCount === 1
            ? t("modal.backup.too_new_one")
            : t("modal.backup.too_new", { count: section.tooNewCount })}
        </Text>
      ) : null}
      {section.unreadableCount > 0 ? (
        <Text style={typography.caption}>
          {section.unreadableCount === 1
            ? t("modal.backup.unreadable_one")
            : t("modal.backup.unreadable", { count: section.unreadableCount })}
        </Text>
      ) : null}
      {problem !== null ? (
        <View style={[styles.folderProblem, { borderColor: colors.outlineVariant }]}>
          <Text
            accessibilityRole="alert"
            style={[typography.body, { color: colors.onErrorContainer }]}
          >
            {problem}
          </Text>
          {section.forgettable ? (
            <Text style={typography.caption}>{t("modal.backup.folder.forget_hint")}</Text>
          ) : null}
          <ModalFooterActions layout="dialog">
            {section.forgettable ? (
              <Button
                label={t("modal.backup.folder.forget")}
                variant="ghost"
                size="sm"
                disabled={busy}
                onPress={onForget}
              />
            ) : null}
            <Button
              label={t("action.retry")}
              variant="secondary"
              size="sm"
              disabled={busy || section.reading}
              onPress={onRetry}
            />
          </ModalFooterActions>
        </View>
      ) : status === null ? (
        <ContentSkeleton label={t("modal.backup.loading")} />
      ) : null}
      {section.groups.length > 0 || section.deleting.length > 0 ? (
        <View style={[styles.groups, section.notInUse ? styles.notInUse : null]}>
          {section.groups.map((group) => (
            <View key={group.pinned ? "pinned" : "rotating"} style={styles.tier}>
              <View>
                <Text style={[typography.body, { fontWeight: "500" }]}>
                  {t(
                    group.pinned ? "modal.backup.section.pinned" : "modal.backup.section.rotating",
                  )}
                </Text>
                <Text style={[typography.caption, styles.sectionHelp]}>
                  {t(
                    group.pinned
                      ? "modal.backup.section.pinned_help"
                      : "modal.backup.section.rotating_help",
                  )}
                </Text>
              </View>
              <View style={styles.sectionList}>{group.entries.map(renderRow)}</View>
            </View>
          ))}
          {section.deleting.length > 0 ? (
            <View style={styles.sectionList}>
              {section.deleting.map((zip) => (
                <BackupDeletingRow
                  key={zip.key}
                  zip={zip}
                  state={covered.get(zip.key) ?? "unfinished"}
                />
              ))}
            </View>
          ) : null}
        </View>
      ) : null}
    </SettingsAccordionSection>
  );
}

/**
 * A zip whose delete started, set aside under its own name: muted, with no
 * action of its own. A delete in the queue covers it, or the notice at the
 * top of the list finishes it.
 */
function BackupDeletingRow({
  zip,
  state,
}: {
  zip: VaultBackupDeleting;
  state: QueuedBackupState | "unfinished";
}) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  const detail =
    zip.sizeBytes > 0
      ? `${t(BACKUP_DELETE_STATE_I18N[state])} · ${formatBytes(zip.sizeBytes)}`
      : t(BACKUP_DELETE_STATE_I18N[state]);
  return (
    <View
      style={[
        styles.deletingRow,
        { backgroundColor: colorAlpha(colors.surfaceContainerHigh, 0.5) },
      ]}
    >
      <Icon name="trash" size={18} color={colors.onSurfaceVariant} />
      <View style={styles.deletingText}>
        <Text
          numberOfLines={1}
          style={zip.name ? [typography.body, { fontWeight: "500" }] : typography.mono}
        >
          {zip.name || zip.fileName}
        </Text>
        <Text style={typography.caption}>{detail}</Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  groups: { gap: spacing.lg },
  folderRow: { flexDirection: "row", alignItems: "center", gap: spacing.xs },
  folderPath: { flex: 1, minWidth: 0, fontSize: 11 },
  folderProblem: {
    borderWidth: 1,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    gap: spacing.xs,
  },
  notInUse: { opacity: 0.75 },
  tier: { gap: spacing.sm },
  sectionHelp: { marginTop: 2, lineHeight: 18 },
  sectionList: { gap: spacing.sm },
  deletingRow: {
    minHeight: 56,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
    borderRadius: radii.md,
    paddingVertical: spacing.md,
    paddingHorizontal: spacing.lg,
    opacity: 0.6,
  },
  deletingText: { flex: 1, minWidth: 0, gap: spacing.xs },
});
