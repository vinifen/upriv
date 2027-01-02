import { useEffect, useState } from "react";
import { BackHandler, Modal as RnModal, StyleSheet, View } from "react-native";
import { DELETE_MODE_I18N, formatDataFolderDeleteError, jobStepCopy } from "@upriv/shared";
import { useDataFolderDelete } from "@upriv/shared/react";
import { DeleteNowModal } from "@/components/DeleteNowModal";
import { Icon } from "@/components/icons";
import { Button, JobProgressBar } from "@/components/ui";
import { Text } from "@/components/ui/Text";
import { useTranslation } from "@/i18n";
import { mobileErrorI18nKey } from "@/lib/errorMessages";
import { useTheme } from "@/theme";
import { colorAlpha, radii, spacing } from "@/theme/tokens";

/**
 * Non-dismissible full-screen overlay covering the app while the active data
 * folder is being deleted on mobile, blocking Android hardware Back until
 * the delete ends or the user confirms OK after an error.
 */
export function DataFolderDeletingScreen() {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  const {
    running,
    waiting,
    failure,
    acknowledgingFailure,
    deleteNowOffered,
    deleteNow,
    acknowledgeFailure,
  } = useDataFolderDelete();
  const [confirmDeleteNow, setConfirmDeleteNow] = useState(false);

  const inUseRunning = running?.target.inUse ? running : null;
  const inUseQueued = waiting.find((item) => item.target.inUse) ?? null;
  const activeRun = inUseRunning ?? (inUseQueued ? running : null);
  const visible = inUseRunning !== null || inUseQueued !== null || failure !== null;

  useEffect(() => {
    if (!deleteNowOffered) setConfirmDeleteNow(false);
  }, [deleteNowOffered]);

  useEffect(() => {
    if (!visible) return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => true);
    return () => sub.remove();
  }, [visible]);

  if (!visible) return null;

  const failureMessage =
    failure !== null
      ? (formatDataFolderDeleteError(failure.error, t) ??
        t(mobileErrorI18nKey(failure.error, "error.unexpected")))
      : null;

  return (
    <>
      <RnModal
        visible
        transparent
        statusBarTranslucent
        animationType="fade"
        onRequestClose={() => {}}
      >
        <View style={[styles.backdrop, { backgroundColor: colors.modalScrim }]}>
          <View
            style={[
              styles.card,
              {
                backgroundColor: colors.surfaceContainerHigh,
              },
            ]}
          >
            <View style={styles.header}>
              <Icon name="trash" size={20} color={colors.onErrorContainer} />
              <Text style={[typography.title, { color: colors.onSurface, flex: 1 }]}>
                {t("modal.data_folder_delete.title")}
              </Text>
            </View>
            {inUseRunning || inUseQueued ? (
              <>
                <JobProgressBar
                  progress={activeRun?.progress ?? null}
                  startedAt={activeRun?.startedAt ?? null}
                  label={t("modal.data_folder_delete.title")}
                  copy={jobStepCopy(
                    activeRun?.progress ?? null,
                    DELETE_MODE_I18N[(activeRun ?? inUseQueued)!.mode].step,
                  )}
                />
                <Text style={[typography.body, { color: colors.onSurfaceVariant }]}>
                  {t(
                    !inUseRunning || inUseRunning.startedAt === null
                      ? "modal.data_folder_delete.screen_queued"
                      : "modal.data_folder_delete.screen_body",
                  )}
                </Text>
                {inUseRunning && deleteNowOffered ? (
                  <View style={styles.actions}>
                    <Button
                      label={t("action.delete_now")}
                      variant="danger"
                      size="md"
                      onPress={() => setConfirmDeleteNow(true)}
                    />
                  </View>
                ) : null}
              </>
            ) : failureMessage ? (
              <>
                <View
                  style={[
                    styles.errorBox,
                    { backgroundColor: colorAlpha(colors.errorContainer, 0.14) },
                  ]}
                >
                  <Text
                    accessibilityRole="alert"
                    style={[typography.body, { color: colors.onErrorContainer }]}
                  >
                    {failureMessage}
                  </Text>
                </View>
                <View style={styles.actions}>
                  <Button
                    label={t("action.ok")}
                    variant="primary"
                    size="md"
                    disabled={acknowledgingFailure}
                    onPress={() => void acknowledgeFailure()}
                  />
                </View>
              </>
            ) : null}
          </View>
        </View>
      </RnModal>
      <DeleteNowModal
        open={confirmDeleteNow && deleteNowOffered}
        subject="data_folder"
        onCancel={() => setConfirmDeleteNow(false)}
        onConfirm={() => {
          setConfirmDeleteNow(false);
          deleteNow();
        }}
      />
    </>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: spacing.xl,
  },
  card: {
    width: "100%",
    maxWidth: 448,
    borderRadius: radii.lg,
    padding: spacing.xl,
    gap: spacing.md,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
  },
  errorBox: {
    borderRadius: radii.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  actions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    paddingTop: spacing.xs,
  },
});
