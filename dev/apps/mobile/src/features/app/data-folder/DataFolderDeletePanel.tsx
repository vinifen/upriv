import { StyleSheet, View } from "react-native";
import { DELETE_MODE_I18N, DELETE_MODES, formatDataFolderDeleteError } from "@upriv/shared";
import {
  useDataFolderDeleteForm,
  type DataFolderDeleteFormTarget,
  type StagedDataFolderDelete,
} from "@upriv/shared/react";
import { shownPath } from "@/components/folder-list";
import { Icon } from "@/components/icons";
import { DeleteModeChoice, FieldLabel, SwitchRow, ThemedInput } from "@/components/settings";
import { Button, Skeleton, SkeletonBar, SkeletonCard } from "@/components/ui";
import { Text } from "@/components/ui/Text";
import { useTranslation } from "@/i18n";
import { mobileErrorI18nKey } from "@/lib/errorMessages";
import { useDataFolderService } from "@/platform/services";
import { useTheme } from "@/theme";
import { colorAlpha, radii, spacing } from "@/theme/tokens";

interface DataFolderDeletePanelProps {
  target: DataFolderDeleteFormTarget;
  /** Existing staged delete for this choice when editing its options before Apply / Continue. */
  initial?: StagedDataFolderDelete | null;
  /** On Android, every data folder delete waits while any vault or work is active. */
  canDelete: boolean;
  /** True while a data folder export is running. */
  dataFolderExporting: boolean;
  /** True when the list draft already switches away from the active data folder. */
  listSwitching?: boolean;
  /** Stages the confirmed deletion on this choice until Apply / Continue runs the queue. */
  onStage: (staged: StagedDataFolderDelete) => void;
  onClose: () => void;
}

/**
 * Inline Delete data folder panel nested inside the choice's own card.
 * Mirrors desktop `DataFolderDeletePanel` with the Android rule that Delete
 * waits for every folder while any vault or background work is active.
 */
export function DataFolderDeletePanel({
  target,
  initial = null,
  canDelete,
  dataFolderExporting,
  listSwitching = false,
  onStage,
  onClose,
}: DataFolderDeletePanelProps) {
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
    unfinished,
    recordedMode,
    phrase,
    holdKey,
    canSubmit,
    submit,
    formatPlainKept,
  } = useDataFolderDeleteForm({
    shownPath,
    target,
    initial,
    dataFolder,
    t,
    idle: canDelete,
    requireIdle: true,
    dataFolderExporting,
    listSwitching,
    onStage,
  });
  const probeErrorText =
    probeError !== null
      ? (formatDataFolderDeleteError(probeError, t) ??
        t(mobileErrorI18nKey(probeError, "modal.data_folder_setup.error_io")))
      : null;

  const muted = [typography.caption, { color: colors.onSurfaceVariant }];

  return (
    <View style={[styles.panel, { borderTopColor: colors.outlineVariant }]}>
      <View style={styles.header}>
        <Icon name="trash" size={16} color={colors.onErrorContainer} />
        <Text style={[typography.body, styles.heading, { color: colors.onSurface }]}>
          {t("modal.data_folder_delete.title")}
        </Text>
      </View>
      {probeErrorText ? (
        <View style={styles.body}>
          <View
            style={[styles.banner, { backgroundColor: colorAlpha(colors.errorContainer, 0.14) }]}
          >
            <Text
              accessibilityRole="alert"
              style={[typography.caption, { color: colors.onErrorContainer }]}
            >
              {probeErrorText}
            </Text>
          </View>
          <View style={styles.actions}>
            <Button label={t("action.cancel")} variant="ghost" size="sm" onPress={onClose} />
            <Button label={t("action.retry")} variant="primary" size="sm" onPress={retryProbe} />
          </View>
        </View>
      ) : !probe ? (
        <View style={styles.body}>
          <Skeleton label={t("modal.info.loading")} style={styles.skeleton}>
            <SkeletonBar width="84%" />
            <SkeletonBar width="66%" />
            {DELETE_MODES.map((mode) => (
              <SkeletonCard key={mode} height={64} />
            ))}
          </Skeleton>
          <View style={styles.actions}>
            <Button label={t("action.cancel")} variant="ghost" size="sm" onPress={onClose} />
            <Button
              label={t("modal.data_folder_delete.stage")}
              variant="danger"
              size="sm"
              disabled
              onPress={() => {}}
            />
          </View>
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
            <Text style={[typography.caption, { color: colors.onErrorContainer }]}>
              {t(holdKey)}
            </Text>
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
          <View style={styles.actions}>
            <Button label={t("action.cancel")} variant="ghost" size="sm" onPress={onClose} />
            <Button
              label={t("modal.data_folder_delete.stage_continue")}
              variant="danger"
              size="sm"
              disabled={!canSubmit}
              onPress={submit}
            />
          </View>
        </View>
      ) : (
        <View style={styles.body}>
          <Text style={muted}>{t("modal.data_folder_delete.help")}</Text>
          {probe.inUse ? (
            <Text style={muted}>{t("modal.data_folder_delete.in_use_note")}</Text>
          ) : null}
          {holdKey ? (
            <Text style={[typography.caption, { color: colors.onErrorContainer }]}>
              {t(holdKey)}
            </Text>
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
          <View style={styles.actions}>
            <Button label={t("action.cancel")} variant="ghost" size="sm" onPress={onClose} />
            <Button
              label={t("modal.data_folder_delete.stage")}
              variant="danger"
              size="sm"
              disabled={!canSubmit}
              onPress={submit}
            />
          </View>
        </View>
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
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
  },
  heading: {
    fontWeight: "500",
    flex: 1,
  },
  body: { gap: spacing.md },
  confirm: { gap: spacing.xs },
  skeleton: { gap: spacing.sm },
  banner: { borderRadius: radii.md, paddingHorizontal: spacing.md, paddingVertical: spacing.sm },
  plainList: { gap: spacing.xs },
  actions: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "flex-end",
    gap: spacing.sm,
  },
});
