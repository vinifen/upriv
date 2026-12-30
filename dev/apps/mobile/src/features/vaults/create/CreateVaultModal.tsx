import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { StyleSheet, Text, View, type ScrollView } from "react-native";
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
import { useAppSettingsContext } from "@/features/app/settings";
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
import { Button, FooterNotice, Modal, ModalFooterActions, ModalFooterNav } from "@/components/ui";
import { RevealScrollView } from "@/components/ui/RevealScrollView";
import { useTapNotPan } from "@/components/ui/ScrimDismiss";
import { CreateVaultStepNav } from "./CreateVaultStepNav";
import { invalidateImportPicks, renderCreateVaultStep } from "./createVaultSteps";
import {
  hereDevice,
  useCreateVaultWizard,
  useDeviceInfo,
  useOnRefusedCreate,
} from "@upriv/shared/react";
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
    focusOpensKeyboard: true,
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
    problems,
    inlineErrors,
    refusedCreates,
    isFirstStep,
    isLastStep,
    canCreate,
    discardConfirmOpen,
    passwordWeakness,
    archivePasswordWeakness,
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

  const paneRef = useRef<ScrollView>(null);
  const paneBodyRef = useRef<View>(null);
  const paneHeight = useRef(0);
  const problemRef = useRef<View>(null);
  useOnRefusedCreate(refusedCreates, () => {
    if (!paneBodyRef.current) return;
    problemRef.current?.measureLayout(paneBodyRef.current, (_x, y, _width, height) => {
      // Its end meets the end of the pane, so the controls above it show too.
      const end = y + height + spacing.lg;
      paneRef.current?.scrollTo({ y: Math.max(0, end - paneHeight.current), animated: true });
    });
  });

  const createVault = () => {
    setCreateError(null);
    try {
      handleCreate();
    } catch (error) {
      setCreateError(t(mobileErrorI18nKey(error)));
    }
  };

  const footer = (
    <View style={{ gap: spacing.sm }}>
      {createError ? (
        <Text style={[typography.caption, { color: colors.onErrorContainer }]}>{createError}</Text>
      ) : null}
      {footerWeaknessOpen && passwordWeakness && !createError ? (
        <FooterNotice>{t(PASSWORD_WEAKNESS_I18N_KEYS[passwordWeakness])}</FooterNotice>
      ) : null}
      {discardConfirmOpen ? (
        <>
          <Text style={typography.bodyMuted}>{t("modal.vault_settings.discard_confirm")}</Text>
          <ModalFooterActions layout="confirm">
            <Button
              variant="danger"
              label={t("modal.vault_settings.discard_confirm_action")}
              onPress={handleDiscardAndClose}
            />
            <Button
              variant="ghost"
              label={t("modal.vault_settings.discard_keep_editing")}
              onPress={dismissFooterConfirm}
            />
          </ModalFooterActions>
        </>
      ) : (
        <ModalFooterNav
          leading={
            isFirstStep ? null : (
              <Button variant="ghost" label={t("vault.create.action.back")} onPress={handleBack} />
            )
          }
          trailing={
            <>
              <Button
                // As an armed Stop: red, and it says what the next press does.
                variant={footerWeaknessOpen ? "danger" : isLastStep ? "primary" : "secondary"}
                label={t(
                  footerWeaknessOpen ? "vault.create.action.confirm" : "vault.create.action.create",
                )}
                disabled={!canCreate || folderListingFailed}
                onPress={createVault}
              />
              {isLastStep ? null : (
                <Button
                  variant="primary"
                  label={t(
                    currentStep === "password"
                      ? "vault.create.step.settings"
                      : "vault.create.action.next",
                  )}
                  disabled={folderListingFailed}
                  onPress={handleNext}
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
      <RevealScrollView
        // Each step starts at its top.
        key={currentStep}
        ref={paneRef}
        onLayout={(event) => {
          paneHeight.current = event.nativeEvent.layout.height;
        }}
        style={styles.pane}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="none"
        nestedScrollEnabled
        showsVerticalScrollIndicator
        {...dismissConfirmOnBodyTap}
      >
        <View ref={paneBodyRef} style={styles.body}>
          {renderCreateVaultStep(currentStep, {
            draft,
            problems,
            errors: inlineErrors,
            refusedCreates,
            problemRef,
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
            passwordWeakness,
            archivePasswordWeakness,
            ...stepFocus,
          })}
        </View>
      </RevealScrollView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  /** It shrinks to the room the dialog has, less while the keyboard is open. */
  pane: { maxHeight: 680 },
  /** The steps are as tall where that room is enough (desktop `min-h-[min(24rem,60dvh)]` parity). */
  body: { minHeight: 280, gap: spacing.md, paddingBottom: spacing.sm },
});
