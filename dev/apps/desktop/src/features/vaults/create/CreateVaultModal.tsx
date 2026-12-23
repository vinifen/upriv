import { useCallback, useEffect, useMemo, useState } from "react";
import { Button, Modal } from "@/components/ui";
import { useAppSettingsContext } from "@/features/system/settings";
import { useTranslation } from "@/i18n";
import { desktopErrorI18nKey } from "@/lib/errorMessages";
import { useCreateVaultService, useDeviceService, useJobService } from "@/platform/services";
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
import { hereDevice, useCreateVaultWizard, useDeviceInfo } from "@upriv/shared/react";
import { CreateVaultStepNav } from "./CreateVaultStepNav";
import { invalidateImportPicks, renderCreateVaultStep } from "./createVaultSteps";

/** Above the buttons and out of the flow, so they stay exactly where they are. */
const FOOTER_NOTICE_CLASS =
  "absolute inset-x-0 bottom-full bg-surface-container-high pb-1.5 text-on-error-container";

interface CreateVaultModalProps {
  open: boolean;
  existingVaultIds: readonly string[];
  existingOrders: readonly number[];
  existingDisplayNames?: readonly string[];
  groups?: readonly VaultGroup[];
  /** The groups did not load: the group fields stay off. */
  groupsUnavailable?: boolean;
  initialDraft?: CreateVaultDraft | null;
  initialStep?: CreateVaultStepId | null;
  onClose: () => void;
  onCreate: (result: CreateVaultResult, passwords: CreateVaultPasswords) => void;
}

export function CreateVaultModal({
  open,
  existingVaultIds,
  existingOrders,
  existingDisplayNames = [],
  groups = NO_VAULT_GROUPS,
  groupsUnavailable = false,
  initialDraft = null,
  initialStep = null,
  onClose,
  onCreate,
}: CreateVaultModalProps) {
  const { t } = useTranslation();
  const createVaultService = useCreateVaultService();
  const jobService = useJobService();
  const {
    settings: appSettings,
    showHiddenVaultsSession,
    reportDataFolderIntegrityFailure,
  } = useAppSettingsContext();
  const deviceInfo = useDeviceInfo(useDeviceService());
  const here = useMemo(() => hereDevice(deviceInfo), [deviceInfo]);
  const lists = useMemo<CreateVaultLists>(
    () => ({ here, appUnlocked: appSettings.unlocked_folders }),
    [here, appSettings.unlocked_folders],
  );
  const [createError, setCreateError] = useState<string | null>(null);

  const reportImportDataFolderFailure = useCallback(
    (error: unknown) => {
      void reportDataFolderIntegrityFailure(error);
    },
    [reportDataFolderIntegrityFailure],
  );

  const includeHidden = appSettings.ui.always_show_hidden_vaults || showHiddenVaultsSession;

  const wizard = useCreateVaultWizard({
    open,
    existingVaultIds,
    existingOrders,
    existingDisplayNames,
    groups,
    lists,
    initialDraft,
    initialStep,
    onCreate,
    onClose,
    testImportPassword: (password, path, job) =>
      createVaultService.testImportPackagePassword(password, path, job),
    errorKey: (error) =>
      desktopErrorI18nKey(error, "vault.create.error.archive_password_test_error"),
    stopJob: (job) => jobService.stop(job, "user"),
    readImportPackageSettings: (importFile, job) =>
      createVaultService.readImportPackageSettings(importFile, job),
    onDataFolderFailure: reportImportDataFolderFailure,
  });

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

  useEffect(() => {
    if (!open) setCreateError(null);
    invalidateImportPicks();
  }, [open]);

  const footer = (
    <div className="relative flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="sm:min-w-0 sm:flex-1">
        <div className="text-sm" aria-live="polite">
          {discardConfirmOpen ? (
            <p className="text-on-surface-variant">{t("modal.settings.discard_confirm")}</p>
          ) : createError ? (
            <p className="text-on-error-container">{createError}</p>
          ) : footerWeaknessOpen ? (
            <div className={FOOTER_NOTICE_CLASS}>
              {passwordWeaknesses.map((weakness) => (
                <p key={weakness}>{t(PASSWORD_WEAKNESS_I18N_KEYS[weakness])}</p>
              ))}
            </div>
          ) : null}
        </div>
        {!discardConfirmOpen ? (
          <div className="flex min-h-10 items-center">
            <Button variant="ghost" size="md" disabled={isFirstStep} onClick={handleBack}>
              {t("vault.create.action.back")}
            </Button>
          </div>
        ) : null}
      </div>
      <div className="flex shrink-0 flex-col gap-2 sm:flex-row sm:flex-wrap sm:justify-end [&_button]:w-full sm:[&_button]:w-auto">
        {discardConfirmOpen ? (
          <>
            <Button variant="ghost" size="md" onClick={dismissFooterConfirm}>
              {t("modal.settings.discard_keep_editing")}
            </Button>
            <Button variant="danger" size="md" onClick={handleDiscardAndClose}>
              {t("modal.settings.discard_confirm_action")}
            </Button>
          </>
        ) : (
          <>
            {isLastStep ? (
              <Button
                variant="primary"
                size="md"
                disabled={!canCreate}
                onClick={() => {
                  setCreateError(null);
                  try {
                    void handleCreate();
                  } catch (error) {
                    setCreateError(t(desktopErrorI18nKey(error)));
                  }
                }}
              >
                {t("vault.create.action.create")}
              </Button>
            ) : (
              <Button variant="primary" size="md" onClick={handleNext}>
                {t("vault.create.action.next")}
              </Button>
            )}
          </>
        )}
      </div>
    </div>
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
      <div className="flex min-h-[min(24rem,60dvh)] min-w-0 flex-1 flex-col">
        <CreateVaultStepNav
          currentStep={currentStep}
          stepStatuses={stepStatuses}
          onSelectStep={goToStep}
        />
        <div
          className="min-h-0 flex-1 overflow-y-auto p-1"
          onPointerDown={() => {
            if (discardConfirmOpen || footerWeaknessOpen) dismissFooterConfirm();
          }}
        >
          {renderCreateVaultStep(currentStep, {
            draft,
            errors: inlineErrors,
            onChange: patchDraft,
            groups,
            groupsUnavailable,
            includeHidden,
            here,
            appUnlocked: appSettings.unlocked_folders,
            appBackups: appSettings.backups,
            onTestImportPassword: handleTestImportPassword,
            onStopTestImportPassword: stopTestImportPassword,
            testingPassword,
            passwordTestStartedAt,
            passwordWeaknesses,
            ...stepFocus,
          })}
        </div>
      </div>
    </Modal>
  );
}
