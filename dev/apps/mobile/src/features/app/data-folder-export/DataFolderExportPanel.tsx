import { BackupScopeOptions } from "@/components/BackupScopeOptions";
import { useRef, useState } from "react";
import { StyleSheet, type TextInput, View } from "react-native";
import {
  DATA_FOLDER_EXPORT_PROGRESS_COPY,
  DATA_FOLDER_ZIP_NAME_MAX_BYTES,
  dataFolderZipNameFromInput,
  dataFolderZipNameIssue,
  dataFolderZipNameIssueI18nKey,
  exportFolderIssue,
  type DataFolderExportTarget,
} from "@upriv/shared";
import { ExportFolderField } from "@/components/ExportFolderField";
import { Icon } from "@/components/icons";
import { FieldHint, FieldLabel, SwitchRow, ThemedInput } from "@/components/settings";
import { Button, JobProgressBar, JobStopButton } from "@/components/ui";
import { Text } from "@/components/ui/Text";
import { useTranslation } from "@/i18n";
import { mobileErrorI18nKey } from "@/lib/errorMessages";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";
import type {
  DataFolderExportControls,
  DataFolderExportDestination,
} from "./dataFolderExportTypes";
import { dataFolderExportReady, startDataFolderExport } from "./startDataFolderExport";

interface DataFolderExportPanelProps {
  controls: DataFolderExportControls;
  destination: DataFolderExportDestination;
  /** The choice of the data folder list whose data folder this panel copies. */
  target: DataFolderExportTarget;
  /** Other work of the window runs (Apply, a data folder delete): Export waits. */
  blocked: boolean;
  onClose: () => void;
}

/**
 * Export, inside a data folder choice's card (its ⋯ menu): what the zip is
 * called, where it goes, and what it holds, then the running copy with Stop.
 * The list section closes it once the copy is written or stopped; a copy that
 * failed says why here, with what was typed. On a phone every export holds
 * every vault, so its note is always the same.
 */
export function DataFolderExportPanel({
  controls,
  destination,
  target,
  blocked,
  onClose,
}: DataFolderExportPanelProps) {
  const { job, failure, onStop } = controls;
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  const running = job !== null && job.target.row === target.row;
  const [backupsBlocked, setBackupsBlocked] = useState(false);
  const ready = !backupsBlocked && !blocked && dataFolderExportReady(controls, destination);
  const nameIssue = dataFolderZipNameIssue(dataFolderZipNameFromInput(destination.zipName));
  const nameIssueKey = nameIssue ? dataFolderZipNameIssueI18nKey(nameIssue) : null;
  const failed = failure !== null && failure.target.row === target.row ? failure : null;
  const nameRef = useRef<TextInput>(null);
  const start = () => {
    if (ready) startDataFolderExport(controls, destination, target);
  };

  /** Return in the name: with no folder yet the keyboard closes, so its field shows; then Export. */
  const nameEntered = () => {
    if (nameIssue) return;
    if (exportFolderIssue(destination.folder.path) !== null) {
      nameRef.current?.blur();
      return;
    }
    start();
  };

  return (
    <View style={[styles.panel, { borderTopColor: colors.outlineVariant }]}>
      <View style={styles.header}>
        <Icon name="download" size={16} color={colors.onSurfaceVariant} />
        <Text style={[typography.body, styles.heading, { color: colors.onSurface }]}>
          {t("modal.data_folder_export.action")}
        </Text>
      </View>
      <Text style={typography.caption}>{t("modal.data_folder_export.body")}</Text>
      <Text style={typography.caption}>{t("modal.data_folder_export.hold_note")}</Text>
      {running ? (
        <View style={styles.group}>
          <JobProgressBar
            progress={job.progress}
            startedAt={job.startedAt}
            label={t("modal.data_folder_export.action")}
            copy={DATA_FOLDER_EXPORT_PROGRESS_COPY}
          />
          <Text style={typography.caption}>{t("modal.data_folder_export.background_note")}</Text>
          <View style={styles.actions}>
            <JobStopButton
              size="sm"
              stoppingSince={job.stoppingSince}
              stoppable={job.progress?.stoppable ?? true}
              onStop={onStop}
              label={t("modal.data_folder_export.stop")}
              stoppingLabel={t("modal.data_folder_export.stopping")}
            />
          </View>
        </View>
      ) : (
        <>
          <View style={styles.group}>
            <FieldLabel>{t("modal.data_folder_export.name_label")}</FieldLabel>
            <FieldHint>{t("modal.data_folder_export.name_hint")}</FieldHint>
            <View style={styles.nameRow}>
              <ThemedInput
                ref={nameRef}
                mono
                value={destination.zipName}
                maxLength={DATA_FOLDER_ZIP_NAME_MAX_BYTES}
                accessibilityLabel={t("modal.data_folder_export.name_label")}
                aria-invalid={nameIssueKey ? true : undefined}
                autoCapitalize="none"
                autoCorrect={false}
                spellCheck={false}
                onChangeText={destination.setZipName}
                returnKeyType={ready ? "go" : "next"}
                onSubmitEditing={nameEntered}
                style={styles.nameInput}
              />
              <Text style={[typography.mono, { color: colors.onSurfaceVariant }]}>.zip</Text>
            </View>
            {nameIssueKey ? (
              <Text
                accessibilityRole="alert"
                style={[typography.caption, { color: colors.onErrorContainer }]}
              >
                {t(nameIssueKey)}
              </Text>
            ) : null}
          </View>
          <ExportFolderField folder={destination.folder} />
          <BackupScopeOptions
            onBlocked={setBackupsBlocked}
            target={target.row}
            whole
            scope={destination.includeBackups}
            onChange={destination.setIncludeBackups}
          />
          <SwitchRow
            value={destination.includeLogs}
            onValueChange={destination.setIncludeLogs}
            label={t("modal.data_folder_export.include_logs")}
            hint={t("modal.data_folder_export.include_logs_help")}
          />
          {failed ? (
            <Text
              accessibilityRole="alert"
              style={[typography.body, { color: colors.onErrorContainer }]}
            >
              {t(mobileErrorI18nKey(failed.error, "toast.data_folder_export_failed"))}
            </Text>
          ) : null}
          <View style={styles.actions}>
            <Button label={t("action.cancel")} variant="ghost" size="sm" onPress={onClose} />
            <Button
              label={t("modal.data_folder_export.confirm")}
              variant="primary"
              size="sm"
              disabled={!ready}
              onPress={start}
            />
          </View>
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  panel: {
    marginTop: spacing.md,
    paddingTop: spacing.md,
    borderTopWidth: StyleSheet.hairlineWidth,
    gap: spacing.md,
  },
  header: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
  heading: { fontWeight: "500", flex: 1 },
  group: { gap: spacing.sm },
  nameRow: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
  nameInput: { flex: 1, minWidth: 0 },
  actions: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "flex-end",
    gap: spacing.sm,
  },
});
