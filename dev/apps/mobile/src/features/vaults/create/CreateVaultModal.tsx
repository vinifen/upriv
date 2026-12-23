import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ScrollView, StyleSheet, Text, View, type ScrollViewProps } from "react-native";
import {
  importCopiesFolder,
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
  importFolderListingFailed,
  releasePendingImport,
  startContentTreeListing,
  subscribeImportFolderListing,
} from "@/platform/native/contentTreeImport";
import { useCreateVaultService, useDeviceService, useJobService } from "@/platform/services";
import { useTranslation } from "@/i18n";
import { mobileErrorI18nKey } from "@/lib/errorMessages";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";
import {
  Button,
  Modal,
  ModalFooterActions,
  ModalFooterNav,
  useModalPanelMaxHeight,
} from "@/components/ui";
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

  /** What the open window holds, until it lets it go or a create takes it. */
  const importPathRef = useRef("");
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
      importPathRef.current = "";
    },
    onClose: () => {
      releasePendingImport(importPathRef.current);
      importPathRef.current = "";
      onClose();
    },
    testImportPassword: (password, path, job) =>
      createVaultService.testImportPackagePassword(password, path, job),
    errorKey: (error) =>
      mobileErrorI18nKey(error, "vault.create.error.archive_password_test_error"),
    stopJob: (job) => jobService.stop(job, "user"),
    readImportPackageSettings: (importFile, job) =>
      createVaultService.readImportPackageSettings(importFile, job),
    onDataFolderFailure: reportImportDataFolderFailure,
  });
  importPathRef.current = open ? wizard.draft.importFilePath : "";
  // The window also goes with its screen, as when the data folder is lost.
  useEffect(() => () => releasePendingImport(importPathRef.current), []);

  const {
    draft,
    currentStep,
    stepStatuses,
    inlineErrors,
    isFirstStep,
    isLastStep,
    canCreate,
    discardConfirmOpen,
    passwordWeaknesses,
    footerWeaknessOpen,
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
  // The files of a folder go in one by one, so they are listed while the window is still open.
  const { importFilePath, importFileName } = draft;
  const copiesFolder = open && importCopiesFolder(draft);
  useEffect(() => {
    if (copiesFolder) startContentTreeListing(importFilePath, importFileName);
  }, [copiesFolder, importFileName, importFilePath]);
  const folderListingFailed = useSyncExternalStore(
    subscribeImportFolderListing,
    () => copiesFolder && importFolderListingFailed(importFilePath),
    () => false,
  );
  useEffect(() => {
    if (folderListingFailed && currentStep !== "source") goToStep("source");
  }, [currentStep, folderListingFailed, goToStep]);
  const dismissConfirmOnBodyTap = useTapNotPan(
    dismissFooterConfirm,
    discardConfirmOpen || footerWeaknessOpen,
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
      {footerWeaknessOpen && !createError ? (
        <Text
          accessibilityLiveRegion="polite"
          style={[
            typography.caption,
            styles.footerNotice,
            { backgroundColor: colors.surfaceContainerHigh, color: colors.onErrorContainer },
          ]}
        >
          {passwordWeaknesses
            .map((weakness) => t(PASSWORD_WEAKNESS_I18N_KEYS[weakness]))
            .join("\n")}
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
      <CreateVaultStepPane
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
          lists,
          folderListingFailed,
          onTestImportPassword: handleTestImportPassword,
          onStopTestImportPassword: stopTestImportPassword,
          testingPassword,
          passwordTestStartedAt,
          passwordWeaknesses,
          ...stepFocus,
        })}
      </CreateVaultStepPane>
    </Modal>
  );
}

/** The step nav, the dialog's header, and its footer, around the step pane. */
const STEP_PANE_CHROME = 52 + 56 + 72;

/**
 * The step pane: as tall as the dialog may be (the keyboard takes its share
 * while it is open), up to 680, with the same height across steps where 280
 * fits (desktop `min-h-[min(24rem,60dvh)]` parity).
 */
function CreateVaultStepPane({ children, ...props }: ScrollViewProps) {
  const panelMaxHeight = useModalPanelMaxHeight();
  const maxHeight = Math.max(120, Math.min(panelMaxHeight - STEP_PANE_CHROME, 680));
  return (
    <ScrollView {...props} style={{ maxHeight, minHeight: Math.min(maxHeight, 280) }}>
      {children}
    </ScrollView>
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
