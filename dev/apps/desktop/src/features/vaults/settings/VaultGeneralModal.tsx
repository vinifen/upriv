import { useMemo } from "react";
import {
  FolderSessionDraft,
  hereDevice,
  useDataFolderPath,
  useDeviceInfo,
  useDeviceRegistry,
  useVaultSettingsDraft,
  type VaultSettingsDraftOptions,
} from "@upriv/shared/react";
import {
  VAULT_BACKUP_LIST,
  VAULT_SETTINGS_MENU_ICON,
  VAULT_SETTINGS_SECTIONS,
  VAULT_UNLOCKED_LIST,
  encryptedFolderOn,
  encryptedFolderUnchosen,
  fixedBackupFolders,
  listDraftBlocks,
  requireVaultEditLockedI18nKey,
  storageModeIsPlaintext,
  vaultEditHold,
  vaultNameTakenMessage,
  vaultSettingsAreaTitleKey,
  type VaultSettings,
  type VaultSettingsAreaId,
  type VaultSettingsSectionId,
} from "@upriv/shared";
import {
  VaultSettingsBackupSection,
  VaultSettingsClipboardSection,
  VaultSettingsCloseSection,
  VaultSettingsOverwritingSection,
  VaultSettingsSection,
  VaultSettingsUnlockedFolderSection,
  VaultSettingsVaultSection,
  useUnlockedFolderDriver,
} from "@/components/settings";
import { Modal, SaveFooter, SavingFields } from "@/components/ui";
import { useAppSettingsContext } from "@/features/app/settings";
import { useTranslation } from "@/i18n";
import { desktopErrorI18nKey } from "@/lib/errorMessages";
import {
  useBackupService,
  useDataFolderService,
  useDeviceService,
  useFolderListService,
  useVaultService,
} from "@/platform/services";
import { VaultSettingsLoadView } from "./VaultSettingsLoadView";

const AREA: VaultSettingsAreaId = "general";

type VaultGeneralModalProps = Pick<
  VaultSettingsDraftOptions,
  | "vault"
  | "pipeline"
  | "groups"
  | "takenNames"
  | "onSaved"
  | "onRenamed"
  | "onPersistBusyChange"
  | "onNotice"
  | "onClose"
>;

/** The General screen of a vault's settings. */
export function VaultGeneralModal(props: VaultGeneralModalProps) {
  const { vault, pipeline } = props;
  const { t, locale } = useTranslation();
  const {
    settings: appSettings,
    dataFolderEpoch,
    reloadSettings,
    reportDataFolderIntegrityFailure,
  } = useAppSettingsContext();
  const deviceRegistry = useDeviceRegistry();
  const deviceInfo = useDeviceInfo(useDeviceService());
  const here = hereDevice(deviceInfo);
  const hereId = here?.id ?? null;
  const driver = useUnlockedFolderDriver(vault !== null, deviceInfo);
  const dataFolderPath = useDataFolderPath(useDataFolderService(), locale, vault !== null);
  const draft = useVaultSettingsDraft({
    ...props,
    hereId,
    dataFolderEpoch,
    vaultService: useVaultService(),
    backupService: useBackupService(),
    folderLists: useFolderListService(),
    reloadSettings,
    onDataFolderLost: (error) => void reportDataFolderIntegrityFailure(error),
    t,
    explain: (error, name) => {
      const taken = vaultNameTakenMessage(error, name, deviceRegistry, t);
      return taken
        ? t(taken.key, taken.params)
        : t(desktopErrorI18nKey(error, "error.settings_save_failed"));
    },
  });
  const { form, saved, locks, patch, save, question } = draft;
  const editHold = useMemo(() => (vault ? vaultEditHold(vault, pipeline) : {}), [pipeline, vault]);

  if (!vault) return null;

  /** The vault should get an unlocked folder on this device, and none is chosen. */
  const unlockedUnchosen = (settings: VaultSettings) =>
    !storageModeIsPlaintext(settings.storage.mode) &&
    encryptedFolderUnchosen(appSettings.unlocked_folders, settings.unlocked_folder, here);
  /**
   * A row of a list misses its path, or names one it may not, or this draft
   * leaves the vault with no unlocked folder here. The app's own switch and
   * list never hold a vault's save.
   */
  const listsBlocked =
    form !== null &&
    saved !== null &&
    ((driver.pending &&
      !storageModeIsPlaintext(form.storage.mode) &&
      form.unlocked_folder.when_encrypted !== saved.unlocked_folder.when_encrypted &&
      encryptedFolderOn(appSettings.unlocked_folders, form.unlocked_folder)) ||
      (unlockedUnchosen(form) && !unlockedUnchosen(saved)) ||
      listDraftBlocks(
        saved.unlocked_folder.devices,
        form.unlocked_folder.devices,
        VAULT_UNLOCKED_LIST,
        hereId,
      ) ||
      // A row may not repeat the data folder nor its upriv-backups.
      listDraftBlocks(
        saved.backup.devices,
        form.backup.devices,
        VAULT_BACKUP_LIST,
        hereId,
        here ? fixedBackupFolders(here.system, dataFolderPath) : [],
      ));

  const section = (sectionId: VaultSettingsSectionId, form: VaultSettings) => {
    const plaintext = storageModeIsPlaintext(form.storage.mode);
    switch (sectionId) {
      case "vault":
        return (
          <VaultSettingsVaultSection
            settings={form.vault}
            hiddenLocked={locks.hidden}
            displayNameLocked={locks.name}
            displayNameProblem={draft.nameProblem}
            otherBackups={draft.otherBackups}
            editHold={editHold}
            onChange={(change) => patch("vault", change)}
            fileManager={form.file_manager}
            onFileManagerChange={(change) => patch("file_manager", change)}
          />
        );
      case "unlocked_folder":
        return (
          <VaultSettingsUnlockedFolderSection
            driver={driver}
            settings={form.unlocked_folder}
            saved={(saved ?? form).unlocked_folder}
            here={here}
            vaultId={vault.id}
            appUnlocked={appSettings.unlocked_folders}
            plaintext={plaintext}
            lockedHint={
              locks.unlocked ? t(requireVaultEditLockedI18nKey("unlocked_folder", editHold)) : null
            }
            confirmLockedHint={
              locks.confirmChanges
                ? t(requireVaultEditLockedI18nKey("unlocked_folder.confirm_changes", editHold))
                : null
            }
            onChange={(change) => patch("unlocked_folder", change)}
          />
        );
      case "auto_close":
        return (
          <VaultSettingsCloseSection
            autoClose={form.auto_close}
            onAutoCloseChange={(change) => patch("auto_close", change)}
          />
        );
      case "clipboard":
        return (
          <VaultSettingsClipboardSection
            clipboard={form.clipboard}
            onClipboardChange={(change) => patch("clipboard", change)}
          />
        );
      case "backup":
        return (
          <VaultSettingsBackupSection
            settings={form.backup}
            saved={(saved ?? form).backup.devices}
            here={here}
            vaultId={vault.id}
            appBackups={appSettings.backup_folders}
            onChange={(change) => patch("backup", change)}
          />
        );
      case "overwriting":
        return (
          <VaultSettingsOverwritingSection
            settings={form.security}
            plaintext={plaintext}
            onChange={(change) => patch("security", change)}
          />
        );
    }
  };

  return (
    <FolderSessionDraft.Provider value={draft.sessions}>
      <Modal
        open
        title={t(vaultSettingsAreaTitleKey(AREA))}
        titleIcon={VAULT_SETTINGS_MENU_ICON[AREA]}
        contextTitle={vault.displayName}
        onClose={question.requestClose}
        panelClassName="max-w-3xl"
        footer={
          form ? (
            <SaveFooter
              save={save}
              question={question}
              canSave={draft.dirty && !draft.saveBlocked && !listsBlocked}
              onSave={draft.submit}
            />
          ) : undefined
        }
      >
        {form ? (
          <SavingFields saving={save.saving} slow={save.slow} question={question}>
            {VAULT_SETTINGS_SECTIONS.map((sectionId) => (
              <VaultSettingsSection
                key={sectionId}
                title={t(`modal.vault_settings.section.${sectionId}`)}
              >
                {section(sectionId, form)}
              </VaultSettingsSection>
            ))}
          </SavingFields>
        ) : (
          <VaultSettingsLoadView load={draft.load} />
        )}
      </Modal>
    </FolderSessionDraft.Provider>
  );
}
