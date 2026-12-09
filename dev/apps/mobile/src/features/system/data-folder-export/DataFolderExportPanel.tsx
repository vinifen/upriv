import { useRef, type RefObject } from "react";
import { StyleSheet, Text, TextInput, View } from "react-native";
import {
  DATA_FOLDER_EXPORT_PROGRESS_COPY,
  DATA_FOLDER_ZIP_NAME_MAX_BYTES,
  dataFolderZipNameFromInput,
  dataFolderZipNameIssue,
  dataFolderZipNameIssueI18nKey,
  fileNameOfPath,
} from "@upriv/shared";
import { ExportFolderField } from "@/components/ExportFolderField";
import { FieldHint, FieldLabel, SwitchRow, ThemedInput } from "@/components/settings";
import { JobProgressBar } from "@/components/ui";
import { useTranslation } from "@/i18n";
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
  nameInputRef?: RefObject<TextInput>;
}

/**
 * Body of the Export a copy option in Data folder: what the zip is called and
 * where it goes, then the running copy, and a saved line once this window saw
 * the zip written. The window footer starts and stops it.
 */
export function DataFolderExportPanel({
  controls,
  destination,
  nameInputRef,
}: DataFolderExportPanelProps) {
  const { job, written } = controls;
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  const nameIssue = dataFolderZipNameIssue(dataFolderZipNameFromInput(destination.zipName));
  const nameIssueKey = nameIssue ? dataFolderZipNameIssueI18nKey(nameIssue) : null;
  const fallbackNameRef = useRef<TextInput>(null);
  const nameRef = nameInputRef ?? fallbackNameRef;

  /** Return in the name: on to the folder picker while no folder is picked, then Export. */
  const nameEntered = () => {
    if (nameIssue) return;
    if (destination.folder.chooseIfMissing()) {
      nameRef.current?.blur();
      return;
    }
    startDataFolderExport(controls, destination);
  };

  return (
    <View style={styles.body}>
      <Text style={typography.caption}>{t("modal.data_folder_export.hold_note")}</Text>
      {job ? (
        <View style={styles.group}>
          <JobProgressBar
            progress={job.progress}
            startedAt={job.startedAt}
            label={t("modal.data_folder_export.title")}
            copy={DATA_FOLDER_EXPORT_PROGRESS_COPY}
          />
          <Text style={typography.caption}>{t("modal.data_folder_export.background_note")}</Text>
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
                returnKeyType={dataFolderExportReady(controls, destination) ? "go" : "next"}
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
          <SwitchRow
            value={destination.includeBackups}
            onValueChange={destination.setIncludeBackups}
            label={t("modal.data_folder_export.include_backups")}
            hint={t("modal.data_folder_export.include_backups_help")}
          />
          {controls.outsideBackups > 0 ? (
            <Text style={typography.caption}>
              {t("modal.data_folder_export.outside_backups", {
                count: String(controls.outsideBackups),
              })}
            </Text>
          ) : null}
          {written ? (
            <Text
              accessibilityRole="text"
              style={[typography.body, { color: colors.vaultStatusOpen }]}
            >
              {t("modal.data_folder_export.done", { name: fileNameOfPath(written.path) })}
            </Text>
          ) : null}
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  body: { gap: spacing.sm },
  group: { gap: spacing.sm },
  nameRow: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
  nameInput: { flex: 1, minWidth: 0 },
});
