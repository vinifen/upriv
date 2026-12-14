import { ActivityIndicator, StyleSheet, Text, View } from "react-native";
import { DELETE_MODE_I18N, formatDataFolderDeleteError, jobStepCopy } from "@upriv/shared";
import { useDataFolderDeleteForm, type DataFolderDeleteModalTarget } from "@upriv/shared/react";
import { DeleteModeChoice, FieldLabel, SwitchRow, ThemedInput } from "@/components/settings";
import { Button, JobProgressBar, Modal, ModalFooterActions } from "@/components/ui";
import { useTranslation } from "@/i18n";
import { mobileErrorI18nKey } from "@/lib/errorMessages";
import { useDataFolderService } from "@/platform/services";
import { useTheme } from "@/theme";
import { colorAlpha, radii, spacing } from "@/theme/tokens";

interface DataFolderDeleteModalProps {
  target: DataFolderDeleteModalTarget | null;
  /** On Android, every data folder delete waits while any vault or work is active. */
  canDelete: boolean;
  /** True while Export a copy is running. */
  dataFolderExporting: boolean;
  /** Called right when a delete starts (e.g. stops the Gate's search). */
  onStartDelete?: () => void;
  /** Called when an in-use delete starts so DataFolderModal closes immediately. */
  onStartInUse?: () => void;
  onClose: () => void;
}

/**
 * Delete data folder dialog on mobile, opened over Data folder or the Gate.
 * Mirrors desktop `DataFolderDeleteModal` with the mobile rule that Delete
 * waits for every folder while any vault or background work is active.
 */
export function DataFolderDeleteModal({ target, ...props }: DataFolderDeleteModalProps) {
  if (!target) return null;
  return (
    <DataFolderDeleteWindow
      key={target.row === null ? "default" : `row:${target.row}`}
      target={target}
      {...props}
    />
  );
}

function DataFolderDeleteWindow({
  target,
  canDelete,
  dataFolderExporting,
  onStartDelete,
  onStartInUse,
  onClose,
}: Omit<DataFolderDeleteModalProps, "target"> & { target: DataFolderDeleteModalTarget }) {
  const { t } = useTranslation();
  const { typography, colors } = useTheme();
  const dataFolder = useDataFolderService();
  const {
    probe,
    probeError,
    retryProbe,
    mode,
    setMode,
    removeOutsideBackups,
    setRemoveOutsideBackups,
    confirm,
    setConfirm,
    thisRunning,
    deleteNowOffered,
    unfinished,
    recordedMode,
    phrase,
    holdKey,
    canSubmit,
    submit,
    formatPlainKept,
  } = useDataFolderDeleteForm({
    target,
    dataFolder,
    t,
    idle: canDelete,
    requireIdle: true,
    dataFolderExporting,
    onStartDelete,
    onStartInUse,
    onClose,
  });
  const probeErrorText =
    probeError !== null
      ? (formatDataFolderDeleteError(probeError, t) ??
        t(mobileErrorI18nKey(probeError, "modal.data_folder_setup.error_io")))
      : null;

  const muted = [typography.body, { color: colors.onSurfaceVariant }];
  const note = [typography.caption, { color: colors.onSurfaceVariant }];

  const footer = thisRunning ? undefined : probeError !== null ? (
    <ModalFooterActions layout="dialog">
      <Button label={t("action.cancel")} variant="ghost" size="md" onPress={onClose} />
      <Button label={t("action.retry")} variant="primary" size="md" onPress={retryProbe} />
    </ModalFooterActions>
  ) : (
    <ModalFooterActions layout="dialog">
      <Button label={t("action.cancel")} variant="ghost" size="md" onPress={onClose} />
      <Button
        label={t(unfinished ? "action.continue_delete" : "modal.data_folder_delete.submit")}
        variant="danger"
        size="md"
        disabled={!canSubmit}
        onPress={submit}
      />
    </ModalFooterActions>
  );

  return (
    <Modal
      open
      title={t("modal.data_folder_delete.title")}
      titleIcon="trash"
      contextTitle={target.label}
      panelClassName="max-w-lg"
      onClose={onClose}
      footer={footer}
    >
      {thisRunning ? (
        <View style={styles.body}>
          <JobProgressBar
            progress={thisRunning.progress}
            startedAt={thisRunning.startedAt}
            label={t("modal.data_folder_delete.title")}
            copy={jobStepCopy(thisRunning.progress, DELETE_MODE_I18N[thisRunning.mode].step)}
          />
          <Text style={note}>{t("modal.data_folder_delete.running")}</Text>
          {deleteNowOffered ? (
            <Text style={note}>{t("modal.data_folder_delete.running_delete_now")}</Text>
          ) : null}
        </View>
      ) : probeErrorText ? (
        <View style={[styles.banner, { backgroundColor: colorAlpha(colors.errorContainer, 0.14) }]}>
          <Text
            accessibilityRole="alert"
            style={[typography.body, { color: colors.onErrorContainer }]}
          >
            {probeErrorText}
          </Text>
        </View>
      ) : !probe ? (
        <View style={styles.loading} accessibilityLabel={t("modal.data_folder.loading")}>
          <ActivityIndicator color={colors.accent} />
          <Text style={muted}>{t("modal.data_folder.loading")}</Text>
        </View>
      ) : unfinished ? (
        <View style={styles.body}>
          <Text style={muted}>
            {t("modal.data_folder_delete.unfinished", {
              mode: t(DELETE_MODE_I18N[recordedMode].title),
            })}
          </Text>
          {probe.inUse ? (
            <Text style={muted}>{t("modal.data_folder_delete.in_use_note")}</Text>
          ) : null}
          {holdKey ? (
            <Text style={[typography.body, { color: colors.onErrorContainer }]}>{t(holdKey)}</Text>
          ) : null}
          <DeleteModeChoice
            value={recordedMode}
            onChange={() => {}}
            describes="data_folder_delete"
            disabled
          />
          {probe.recordedOutsideBackups || probe.hasOutsideBackups ? (
            <SwitchRow
              label={t("modal.data_folder_delete.outside_backups")}
              hint={t("modal.data_folder_delete.outside_backups_help")}
              value={probe.recordedOutsideBackups}
              onValueChange={() => {}}
              disabled
            />
          ) : null}
        </View>
      ) : (
        <View style={styles.body}>
          <Text style={muted}>{t("modal.data_folder_delete.help")}</Text>
          {probe.inUse ? (
            <Text style={muted}>{t("modal.data_folder_delete.in_use_note")}</Text>
          ) : null}
          {holdKey ? (
            <Text style={[typography.body, { color: colors.onErrorContainer }]}>{t(holdKey)}</Text>
          ) : null}
          {probe.tooNew ? (
            <View
              style={[styles.banner, { backgroundColor: colorAlpha(colors.errorContainer, 0.2) }]}
            >
              <Text
                accessibilityRole="alert"
                style={[typography.caption, { color: colors.onSurface }]}
              >
                {t("modal.data_folder_delete.too_new")}
              </Text>
            </View>
          ) : null}
          {probe.plainKept.length > 0 ? (
            <View
              style={[
                styles.banner,
                styles.plainList,
                { backgroundColor: colorAlpha(colors.errorContainer, 0.14) },
              ]}
            >
              <Text
                accessibilityRole="alert"
                style={[typography.caption, { color: colors.onErrorContainer }]}
              >
                {t("modal.data_folder_delete.plain_kept")}
              </Text>
              {probe.plainKept.map((item, index) => (
                <Text
                  key={`${item.vault}:${item.reason}:${index}`}
                  style={[typography.caption, { color: colors.onErrorContainer }]}
                >
                  {"• "}
                  {formatPlainKept(item, probe)}
                </Text>
              ))}
            </View>
          ) : null}
          <DeleteModeChoice
            value={mode}
            onChange={setMode}
            describes="data_folder_delete"
            disabled={holdKey !== null}
          />
          <SwitchRow
            label={t("modal.data_folder_delete.outside_backups")}
            hint={t(
              probe.hasOutsideBackups
                ? "modal.data_folder_delete.outside_backups_help"
                : "modal.data_folder_delete.outside_backups_none",
            )}
            value={probe.hasOutsideBackups && removeOutsideBackups}
            onValueChange={setRemoveOutsideBackups}
            disabled={holdKey !== null || !probe.hasOutsideBackups}
          />
          <View style={styles.confirm}>
            <FieldLabel disabled={holdKey !== null}>
              {t("modal.data_folder_delete.confirm", { phrase })}
            </FieldLabel>
            <Text style={typography.mono}>{phrase}</Text>
            <ThemedInput
              value={confirm}
              onChangeText={setConfirm}
              onSubmitEditing={submit}
              accessibilityLabel={t("modal.data_folder_delete.confirm", { phrase })}
              disabled={holdKey !== null}
              autoCapitalize="none"
              autoComplete="off"
              autoCorrect={false}
              spellCheck={false}
              mono
            />
          </View>
        </View>
      )}
    </Modal>
  );
}

const styles = StyleSheet.create({
  body: { gap: spacing.md },
  confirm: { gap: spacing.xs },
  loading: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    paddingVertical: spacing.md,
  },
  banner: { borderRadius: radii.md, paddingHorizontal: spacing.md, paddingVertical: spacing.sm },
  plainList: { gap: spacing.xs },
});
