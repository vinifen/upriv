import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ScrollView, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  NO_VAULT_GROUPS,
  PASSWORD_WEAKNESS_I18N_KEYS,
  type CreateVaultDraft,
  type CreateVaultLists,
  type CreateVaultPasswords,
  type CreateVaultResult,
  type CreateVaultStepId,
  type VaultGroup,
} from "@upriv/shared";
import { useAppSettingsContext } from "@/features/system/settings";
import {
  importFolderListingError,
  releaseContentTree,
  releasePendingImport,
  retainsPendingImport,
  subscribeImportFolderListing,
} from "@/platform/native/contentTreeImport";
import { useCreateVaultService, useDeviceService, useJobService } from "@/platform/services";
import { useTranslation } from "@/i18n";
import { mobileErrorI18nKey } from "@/lib/errorMessages";
import { useTheme } from "@/theme";
import { MODAL_MAX_HEIGHT_RATIO, spacing } from "@/theme/tokens";
import { Button, Modal, ModalFooterActions, ModalFooterNav } from "@/components/ui";
import { useTapNotPan } from "@/components/ui/ScrimDismiss";
import { CreateVaultStepNav } from "./CreateVaultStepNav";
import { invalidateImportPicks, renderCreateVaultStep } from "./createVaultSteps";
import { hereDevice, useCreateVaultWizard, useDeviceInfo } from "@upriv/shared/react";
import type { VaultListsContext } from "@/features/vaults/settings/vaultSettingsForm";

/** A new vault has no lists saved yet: every row of the draft is checked against the path rules. */
const NOTHING_SAVED: VaultListsContext["saved"] = { unlocked: {}, backups: {} };

interface CreateVaultModalProps {
  open: boolean;
  onClose: () => void;
  existingVaultIds: readonly string[];
  existingOrders: readonly number[];
  existingDisplayNames?: readonly string[];
  groups?: readonly VaultGroup[];
  /** The groups did not load: the group fields stay off. */
  groupsUnavailable?: boolean;
  initialDraft?: CreateVaultDraft | null;
  initialStep?: CreateVaultStepId | null;
  onCreate: (result: CreateVaultResult, passwords: CreateVaultPasswords) => void;
}

/** Create-vault wizard — same step flow as desktop `CreateVaultModal`. */
export function CreateVaultModal({
  open,
  onClose,
  existingVaultIds,
  existingOrders,
  existingDisplayNames = [],
  groups = NO_VAULT_GROUPS,
  groupsUnavailable = false,
  initialDraft = null,
  initialStep = null,
  onCreate,
}: CreateVaultModalProps) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  const insets = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();
  const createVaultService = useCreateVaultService();
  const jobService = useJobService();
  const {
    settings: appSettings,
    showHiddenVaultsSession,
    reportDataFolderIntegrityFailure,
  } = useAppSettingsContext();
  const deviceInfo = useDeviceInfo(useDeviceService());
  const here = useMemo(() => hereDevice(deviceInfo), [deviceInfo]);
  const [createError, setCreateError] = useState<string | null>(null);
  const lists = useMemo<VaultListsContext>(
    () => ({ app: appSettings, saved: NOTHING_SAVED, here, vaultId: null }),
    [appSettings, here],
  );
  const wizardLists = useMemo<CreateVaultLists>(
    () => ({ here, appUnlocked: appSettings.unlocked_folders }),
    [here, appSettings.unlocked_folders],
  );

  const reportImportDataFolderFailure = useCallback(
    (error: unknown) => {
      void reportDataFolderIntegrityFailure(error);
    },
    [reportDataFolderIntegrityFailure],
  );

  const includeHidden = appSettings.ui.always_show_hidden_vaults || showHiddenVaultsSession;

  const stepPaneMaxHeight = useMemo(() => {
    const framePadTop = Math.max(insets.top, spacing.md);
    const framePadBottom = Math.max(insets.bottom, spacing.md);
    const dialogMaxHeight = Math.max(
      240,
      Math.round(windowHeight * MODAL_MAX_HEIGHT_RATIO) - framePadTop - framePadBottom,
    );
    const chromeReserve = 52 + 56 + 72;
    return Math.max(120, Math.min(dialogMaxHeight - chromeReserve, 680));
  }, [insets.bottom, insets.top, windowHeight]);

  const importPathRef = useRef("");
  const keepImportCopy = useRef(false);
  const wizard = useCreateVaultWizard({
    open,
    existingVaultIds,
    existingOrders,
    existingDisplayNames,
    groups,
    lists: wizardLists,
    initialDraft,
    initialStep,
    onCreate: (result, passwords) => {
      onCreate(result, passwords);
      keepImportCopy.current = retainsPendingImport(result.importFilePath ?? "");
    },
    onClose: () => {
      const path = importPathRef.current;
      const keep = keepImportCopy.current;
      keepImportCopy.current = false;
      if (keep) releaseContentTree(path);
      else void releasePendingImport(path).catch(() => undefined);
      onClose();
    },
    testImportPassword: (password, importFile, job) =>
      createVaultService.testImportPackagePassword(password, importFile, job),
    errorKey: (error) =>
      mobileErrorI18nKey(error, "vault.create.error.archive_password_test_error"),
    stopJob: (job) => jobService.stop(job, "user"),
    readImportPackageSettings: (importFile) =>
      createVaultService.readImportPackageSettings(importFile),
    onDataFolderFailure: reportImportDataFolderFailure,
  });
  importPathRef.current = wizard.draft.importFilePath;

  const {
    draft,
    currentStep,
    stepStatuses,
    inlineErrors,
    isFirstStep,
    isLastStep,
    canCreate,
    discardConfirmOpen,
    passwordWeakness,
    footerPasswordWeakness,
    testingPassword,
    passwordTestStartedAt,
    patchDraft,
    goToStep,
    handleBack,
    handleNext,
    handleCreate,
    handleTestImportPassword,
    stopTestImportPassword,
    requestClose,
    handleDiscardAndClose,
    dismissFooterConfirm,
    stepFocus,
  } = wizard;
  const folderListingFailed = useSyncExternalStore(
    subscribeImportFolderListing,
    () =>
      wizard.draft.source === "import" &&
      wizard.draft.importShape === "directory" &&
      importFolderListingError(wizard.draft.importFilePath) != null,
    () => false,
  );
  useEffect(() => {
    if (folderListingFailed && currentStep !== "source") goToStep("source");
  }, [currentStep, folderListingFailed, goToStep]);
  const dismissConfirmOnBodyTap = useTapNotPan(
    dismissFooterConfirm,
    discardConfirmOpen || footerPasswordWeakness !== null,
  );

  useEffect(() => {
    if (!open) setCreateError(null);
    invalidateImportPicks();
  }, [open]);

  const footer = (
    <View style={{ gap: spacing.sm }}>
      {createError ? (
        <Text style={[typography.caption, { color: colors.onErrorContainer }]}>{createError}</Text>
      ) : null}
      {footerPasswordWeakness && !createError ? (
        <Text
          accessibilityLiveRegion="polite"
          style={[
            typography.caption,
            styles.footerNotice,
            { backgroundColor: colors.surfaceContainerHigh, color: colors.onErrorContainer },
          ]}
        >
          {t(PASSWORD_WEAKNESS_I18N_KEYS[footerPasswordWeakness])}
        </Text>
      ) : null}
      {discardConfirmOpen ? (
        <>
          <Text style={typography.bodyMuted}>{t("modal.settings.discard_confirm")}</Text>
          <ModalFooterActions layout="confirm">
            <Button
              variant="danger"
              label={t("modal.settings.discard_confirm_action")}
              onPress={handleDiscardAndClose}
            />
            <Button
              variant="ghost"
              label={t("modal.settings.discard_keep_editing")}
              onPress={dismissFooterConfirm}
            />
          </ModalFooterActions>
        </>
      ) : (
        <ModalFooterNav
          leading={
            <Button
              variant="ghost"
              label={t("vault.create.action.back")}
              disabled={isFirstStep}
              onPress={handleBack}
            />
          }
          trailing={
            <>
              {isLastStep ? (
                <Button
                  variant="primary"
                  label={t("vault.create.action.create")}
                  disabled={!canCreate || folderListingFailed}
                  onPress={() => {
                    setCreateError(null);
                    try {
                      handleCreate();
                    } catch (error) {
                      setCreateError(t(mobileErrorI18nKey(error)));
                    }
                  }}
                />
              ) : (
                <Button
                  variant="primary"
                  label={t("vault.create.action.next")}
                  disabled={folderListingFailed}
                  onPress={() => {
                    if (folderListingFailed) return;
                    handleNext();
                  }}
                />
              )}
            </>
          }
        />
      )}
    </View>
  );

  return (
    <Modal
      open={open}
      title={t("vault.create.title")}
      titleIcon="add"
      onClose={requestClose}
      panelClassName="max-w-3xl"
      bodyScroll={false}
      footer={footer}
    >
      <CreateVaultStepNav
        currentStep={currentStep}
        stepStatuses={stepStatuses}
        onSelectStep={(step) => {
          if (folderListingFailed && step !== "source") return;
          goToStep(step);
        }}
      />
      <ScrollView
        style={{
          maxHeight: stepPaneMaxHeight,
          // Stable pane height across steps (desktop `min-h-[min(24rem,60dvh)]` parity).
          minHeight: Math.min(stepPaneMaxHeight, 280),
        }}
        contentContainerStyle={styles.body}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="none"
        nestedScrollEnabled
        showsVerticalScrollIndicator
        {...dismissConfirmOnBodyTap}
      >
        {renderCreateVaultStep(currentStep, {
          draft,
          errors: inlineErrors,
          onChange: patchDraft,
          groups,
          groupsUnavailable,
          includeHidden,
          existingDisplayNames,
          lists,
          onTestImportPassword: handleTestImportPassword,
          onStopTestImportPassword: stopTestImportPassword,
          testingPassword,
          passwordTestStartedAt,
          passwordWeakness,
          ...stepFocus,
        })}
      </ScrollView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  body: { gap: spacing.md, paddingBottom: spacing.sm },
  /** Above the buttons and out of the flow, so they stay exactly where they are. */
  footerNotice: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: "100%",
    paddingBottom: spacing.xs,
  },
});
