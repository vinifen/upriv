import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useUnlockedFolderDriver } from "@/components/settings";
import { Button, FooterNotice, Modal } from "@/components/ui";
import { useAppSettingsContext } from "@/features/app/settings";
import { useTranslation } from "@/i18n";
import { desktopErrorI18nKey } from "@/lib/errorMessages";
import {
  useCreateVaultService,
  useDataFolderService,
  useDeviceService,
  useJobService,
} from "@/platform/services";
import {
  NO_VAULT_GROUPS,
  encryptedFolderOn,
  PASSWORD_WEAKNESS_I18N_KEYS,
  type CreateVaultDraft,
  type CreateVaultLists,
  type CreateVaultPasswords,
  type CreateVaultResult,
  type CreateVaultStepId,
  type TakenVaultName,
  type VaultGroup,
} from "@upriv/shared";
import {
  hereDevice,
  useCreateVaultWizard,
  useDataFolderPath,
  useDeviceInfo,
  useOnRefusedCreate,
} from "@upriv/shared/react";
import { CreateVaultStepNav } from "./CreateVaultStepNav";
import { invalidateImportPicks, renderCreateVaultStep } from "./createVaultSteps";

interface CreateVaultModalProps {
  open: boolean;
  /** The names no new vault takes. */
  takenNames: readonly TakenVaultName[];
  existingOrders: readonly number[];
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
  takenNames,
  existingOrders,
  groups = NO_VAULT_GROUPS,
  groupsUnavailable = false,
  initialDraft = null,
  initialStep = null,
  onClose,
  onCreate,
}: CreateVaultModalProps) {
  const { t, locale } = useTranslation();
  const createVaultService = useCreateVaultService();
  const jobService = useJobService();
  const {
    settings: appSettings,
    showHiddenVaultsSession,
    reportDataFolderIntegrityFailure,
  } = useAppSettingsContext();
  const deviceInfo = useDeviceInfo(useDeviceService());
  const here = useMemo(() => hereDevice(deviceInfo), [deviceInfo]);
  const driver = useUnlockedFolderDriver(open, deviceInfo);
  const [folderSwitchEdited, setFolderSwitchEdited] = useState(false);
  const dataFolder = useDataFolderPath(useDataFolderService(), locale, open);
  const lists = useMemo<CreateVaultLists>(
    () => ({ here, appUnlocked: appSettings.unlocked_folders, dataFolder }),
    [here, appSettings.unlocked_folders, dataFolder],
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
    takenNames,
    existingOrders,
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

  useEffect(() => {
    if (!open) {
      setCreateError(null);
      setFolderSwitchEdited(false);
    }
    invalidateImportPicks();
  }, [open]);

  const problemRef = useRef<HTMLDivElement>(null);
  useOnRefusedCreate(refusedCreates, () => {
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    // Its end meets the end of the pane, so the controls above it show too.
    problemRef.current?.scrollIntoView({ block: "end", behavior: reduce ? "auto" : "smooth" });
  });

  const driverPending =
    folderSwitchEdited &&
    driver.pending &&
    draft.storage.mode !== "plain_text" &&
    encryptedFolderOn(appSettings.unlocked_folders, draft.unlocked_folder);

  const createVault = () => {
    if (driverPending) return;
    setCreateError(null);
    try {
      handleCreate();
    } catch (error) {
      setCreateError(t(desktopErrorI18nKey(error)));
    }
  };

  const footer = (
    <div className="relative flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="sm:min-w-0 sm:flex-1">
        <div className="text-sm" aria-live="polite">
          {discardConfirmOpen ? (
            <p className="text-on-surface-variant">{t("modal.vault_settings.discard_confirm")}</p>
          ) : createError ? (
            <p className="text-on-error-container">{createError}</p>
          ) : footerWeaknessOpen && passwordWeakness ? (
            <FooterNotice>{t(PASSWORD_WEAKNESS_I18N_KEYS[passwordWeakness])}</FooterNotice>
          ) : null}
        </div>
        {!discardConfirmOpen && !isFirstStep ? (
          <div className="flex min-h-10 items-center">
            <Button variant="ghost" size="md" onClick={handleBack}>
              {t("vault.create.action.back")}
            </Button>
          </div>
        ) : null}
      </div>
      <div className="flex shrink-0 flex-col gap-2 sm:flex-row sm:flex-wrap sm:justify-end [&_button]:w-full sm:[&_button]:w-auto">
        {discardConfirmOpen ? (
          <>
            <Button variant="ghost" size="md" onClick={dismissFooterConfirm}>
              {t("modal.vault_settings.discard_keep_editing")}
            </Button>
            <Button variant="danger" size="md" onClick={handleDiscardAndClose}>
              {t("modal.vault_settings.discard_confirm_action")}
            </Button>
          </>
        ) : (
          <>
            <Button
              // As an armed Stop: red, and it says what the next press does.
              variant={footerWeaknessOpen ? "danger" : isLastStep ? "primary" : "secondary"}
              size="md"
              disabled={!canCreate || driverPending}
              onClick={createVault}
            >
              {t(footerWeaknessOpen ? "vault.create.action.confirm" : "vault.create.action.create")}
            </Button>
            {isLastStep ? null : (
              <Button variant="primary" size="md" onClick={handleNext}>
                {t(
                  currentStep === "password"
                    ? "vault.create.step.settings"
                    : "vault.create.action.next",
                )}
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
          // Each step starts at its top.
          key={currentStep}
          className="min-h-0 flex-1 overflow-y-auto p-1"
          onPointerDown={() => {
            if (discardConfirmOpen || footerWeaknessOpen) dismissFooterConfirm();
          }}
        >
          {renderCreateVaultStep(currentStep, {
            draft,
            takenNames,
            problems,
            errors: inlineErrors,
            refusedCreates,
            problemRef,
            driver,
            onChange: (patch) => {
              if (
                patch.unlocked_folder &&
                patch.unlocked_folder.when_encrypted !== draft.unlocked_folder.when_encrypted
              ) {
                setFolderSwitchEdited(true);
              }
              patchDraft(patch);
            },
            groups,
            groupsUnavailable,
            includeHidden,
            here,
            appUnlocked: appSettings.unlocked_folders,
            appBackups: appSettings.backup_folders,
            onTestImportPassword: handleTestImportPassword,
            onStopTestImportPassword: stopTestImportPassword,
            testingPassword,
            passwordTestStartedAt,
            passwordWeakness,
            archivePasswordWeakness,
            ...stepFocus,
          })}
        </div>
      </div>
    </Modal>
  );
}
