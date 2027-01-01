import { useMemo } from "react";
import {
  VAULT_BACKUP_LIST,
  VAULT_SETTINGS_MENU_ICON,
  VAULT_UNLOCKED_LIST,
  listDraftBlocks,
  requireVaultEditLockedI18nKey,
  vaultEditHold,
  vaultNameTakenMessage,
  vaultSettingsAreaTitleKey,
  type VaultSettingsAreaId,
} from "@upriv/shared";
import {
  FolderSessionDraft,
  hereDevice,
  useDeviceInfo,
  useDeviceRegistry,
  useVaultSettingsDraft,
  type VaultSettingsDraftOptions,
} from "@upriv/shared/react";
import { shownPath } from "@/components/folder-list";
import { Modal, SaveFooter, SavingFields } from "@/components/ui";
import { useAppSettingsContext } from "@/features/app/settings";
import { useTranslation } from "@/i18n";
import { mobileErrorI18nKey } from "@/lib/errorMessages";
import {
  useBackupService,
  useDeviceService,
  useFolderListService,
  useVaultService,
} from "@/platform/services";
import { VaultSettingsLoadView } from "./VaultSettingsLoadView";
import { VaultSettingsForm } from "./vaultSettingsForm";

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
  const { t } = useTranslation();
  const {
    settings: appSettings,
    dataFolderEpoch,
    reloadSettings,
    reportDataFolderIntegrityFailure,
  } = useAppSettingsContext();
  const deviceRegistry = useDeviceRegistry();
  const here = hereDevice(useDeviceInfo(useDeviceService()));
  const hereId = here?.id ?? null;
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
      const taken = vaultNameTakenMessage(error, name, deviceRegistry, t, shownPath);
      return taken
        ? t(taken.key, taken.params)
        : t(mobileErrorI18nKey(error, "error.settings_save_failed"));
    },
  });
  const { form, saved, locks, save, question } = draft;
  const editHold = useMemo(() => (vault ? vaultEditHold(vault, pipeline) : {}), [pipeline, vault]);

  if (!vault) return null;

  /** A row of a list misses its path, or names one it may not. */
  const listsBlocked =
    form !== null &&
    saved !== null &&
    (listDraftBlocks(
      saved.unlocked_folder.devices,
      form.unlocked_folder.devices,
      VAULT_UNLOCKED_LIST,
      hereId,
    ) ||
      listDraftBlocks(saved.backup.devices, form.backup.devices, VAULT_BACKUP_LIST, hereId));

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
            <VaultSettingsForm
              draft={form}
              patchDraft={draft.patch}
              displayNameLocked={locks.name}
              displayNameProblem={draft.nameProblem}
              otherBackups={draft.otherBackups}
              unlockedLockedHint={
                locks.unlocked
                  ? t(requireVaultEditLockedI18nKey("unlocked_folder", editHold))
                  : null
              }
              unlockedConfirmLockedHint={
                locks.confirmChanges
                  ? t(requireVaultEditLockedI18nKey("unlocked_folder.confirm_changes", editHold))
                  : null
              }
              editHold={editHold}
              lists={{
                app: appSettings,
                saved: {
                  unlocked: (saved ?? form).unlocked_folder.devices,
                  backups: (saved ?? form).backup.devices,
                },
                here,
                vaultId: vault.id,
              }}
              hiddenLocked={locks.hidden}
            />
          </SavingFields>
        ) : (
          <VaultSettingsLoadView load={draft.load} />
        )}
      </Modal>
    </FolderSessionDraft.Provider>
  );
}
