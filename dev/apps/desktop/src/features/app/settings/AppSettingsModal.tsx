import { useEffect, useState } from "react";
import {
  APP_BACKUP_LIST,
  APP_SETTINGS_SECTIONS,
  APP_UNLOCKED_LIST,
  appUnlockedFixedFolders,
  catalogTranslator,
  dataFolderGoneRpcError,
  encryptedFolderUnchosen,
  fixedBackupFolders,
  holdsTooNew,
  listDraftBlocks,
  loadLocale,
  type AppSettings,
  type AppSettingsSectionId,
  type HereDevice,
} from "@upriv/shared";
import {
  FolderSessionDraft,
  hereDevice,
  useAppSettingsDraft,
  useDataFolderIntegrityClose,
  useDeviceInfo,
  useThemeChoice,
  type ThemeChoice,
} from "@upriv/shared/react";
import {
  VaultSettingsSection,
  useUnlockedFolderDriver,
  type UnlockedFolderDriver,
} from "@/components/settings";
import { Modal, SaveFooter, SavingFields } from "@/components/ui";
import { useTranslation } from "@/i18n";
import { desktopErrorI18nKey } from "@/lib/errorMessages";
import {
  useDataFolderService,
  useDeviceService,
  useFolderListService,
  useTooNew,
} from "@/platform/services";
import { useAppSettingsContext } from "./AppSettingsContext";
import {
  AppSettingsBackupsSection,
  AppSettingsGeneralSection,
  AppSettingsThemesSection,
  AppSettingsGroupDragSection,
  AppSettingsHiddenVaultsSection,
  AppSettingsLanguageSection,
  AppSettingsLoggingSection,
  AppSettingsPasswordsSection,
  AppSettingsUnlockedFoldersSection,
  AppSettingsVaultListSection,
} from "./appSettingsForm";

interface AppSettingsModalProps {
  open: boolean;
  onClose: () => void;
  /** Report unsaved draft so the list shell can refuse opening Data folder. */
  onDirtyChange?: (dirty: boolean) => void;
  /** A vault is open: this device's unlocked folders keep their rows and choice. */
  hasOpenVault?: boolean;
  /** List toast. */
  onNotice: (message: string, durationMs?: number) => void;
  /** A vault's display name, by id, for what a save says. */
  vaultName?: (vaultId: string) => string;
}

/**
 * App settings for the **active** data folder (language, general UI, vault list, groups, logging, hidden vaults).
 * Creating groups lives in `VaultGroupsModal` (gear menu). Data folder is `DataFolderModal`.
 */
export function AppSettingsModal({
  open,
  onClose,
  onDirtyChange,
  hasOpenVault = false,
  onNotice,
  vaultName = (vaultId) => vaultId,
}: AppSettingsModalProps) {
  const { t } = useTranslation();
  const dataFolderService = useDataFolderService();
  const deviceInfo = useDeviceInfo(useDeviceService());
  const here = hereDevice(deviceInfo);
  const hereId = here?.id ?? null;
  const driver = useUnlockedFolderDriver(open, deviceInfo);
  const settingsTooNew = holdsTooNew(useTooNew(), "app_settings");
  const source = useAppSettingsContext();
  const { getSettingsSnapshot, reportDataFolderIntegrityFailure } = source;
  const draft = useAppSettingsDraft({
    open,
    onClose,
    source,
    folderLists: useFolderListService(),
    hereId,
    hasOpenVault,
    onNotice,
    vaultName,
    t,
    textsOf: async (locale) => catalogTranslator(await loadLocale(locale)),
    errorKey: (error) => desktopErrorI18nKey(error, "error.settings_save_failed"),
  });
  const { form, base, patch, dirty, save, question } = draft;
  const themeChoice = useThemeChoice(form.ui.theme, (change) => patch("ui", change));

  useEffect(() => {
    onDirtyChange?.(dirty);
    return () => onDirtyChange?.(false);
  }, [dirty, onDirtyChange]);

  const [dataFolderPath, setDataFolderPath] = useState<string | null>(null);
  const [resolveFailure, setResolveFailure] = useState<unknown>(null);
  useEffect(() => {
    setDataFolderPath(null);
    setResolveFailure(null);
    if (!open) return;
    let current = true;
    dataFolderService
      .resolve({ initialSettings: { locale: getSettingsSnapshot().ui.locale } })
      .then((resolved) => {
        if (!current) return;
        if (resolved.status === "found") setDataFolderPath(resolved.rootPath);
        else setResolveFailure(dataFolderGoneRpcError());
      })
      .catch((error: unknown) => {
        if (current) setResolveFailure(error);
      });
    return () => {
      current = false;
    };
  }, [getSettingsSnapshot, open, dataFolderService]);
  useDataFolderIntegrityClose(open, resolveFailure, reportDataFolderIntegrityFailure, onClose);

  if (!open) return null;

  // Save waits only when this draft leaves encrypted vaults with no folder here, so
  // a switch another device turned on never holds an unrelated save.
  const unlockedUnchosen =
    encryptedFolderUnchosen(form.unlocked_folders, null, here) &&
    !encryptedFolderUnchosen(base.unlocked_folders, null, here);
  const listsBlocked =
    (driver.pending &&
      form.unlocked_folders.when_encrypted &&
      !base.unlocked_folders.when_encrypted) ||
    unlockedUnchosen ||
    // The same rows the list marks: a row may not repeat Beside the data folder.
    listDraftBlocks(
      base.unlocked_folders.devices,
      form.unlocked_folders.devices,
      APP_UNLOCKED_LIST,
      hereId,
      here ? appUnlockedFixedFolders(here.system, dataFolderPath) : [],
    ) ||
    // A row may not repeat the data folder nor its upriv-backups.
    listDraftBlocks(
      base.backup_folders.devices,
      form.backup_folders.devices,
      APP_BACKUP_LIST,
      hereId,
      here ? fixedBackupFolders(here.system, dataFolderPath) : [],
    );

  return (
    <FolderSessionDraft.Provider value={draft.sessions}>
      <Modal
        open
        title={t("modal.app_settings.title")}
        titleIcon="settings"
        onClose={question.requestClose}
        panelClassName="max-w-3xl"
        footer={
          settingsTooNew ? undefined : (
            <SaveFooter
              save={save}
              question={question}
              canSave={dirty && !listsBlocked}
              onSave={draft.submit}
            />
          )
        }
      >
        {settingsTooNew ? (
          <p
            className="mb-3 rounded-xl border border-error-container/40 bg-error-container/10 px-4 py-3 text-sm text-on-surface"
            role="status"
          >
            {t("modal.app_settings.too_new")}
          </p>
        ) : null}
        <SavingFields saving={save.saving} slow={save.slow} question={question}>
          {APP_SETTINGS_SECTIONS.map((sectionId) => (
            <VaultSettingsSection
              key={sectionId}
              title={t(`modal.app_settings.section.${sectionId}`)}
            >
              {/* A newer Upriv's app_settings.toml: every field shows its default and none changes. */}
              <fieldset disabled={settingsTooNew} className="min-w-0">
                {renderAppSettingsSection(sectionId, form, patch, {
                  themeChoice,
                  showHiddenVaultsSession: draft.showHidden,
                  onShowHiddenVaultsSessionChange: draft.setShowHidden,
                  driver,
                  saved: base,
                  here,
                  dataFolderPath,
                  unlockedLockedHint: hasOpenVault
                    ? t("modal.app_settings.field.unlocked_folders.locked")
                    : null,
                })}
              </fieldset>
            </VaultSettingsSection>
          ))}
        </SavingFields>
      </Modal>
    </FolderSessionDraft.Provider>
  );
}

interface SectionContext {
  themeChoice: ThemeChoice;
  showHiddenVaultsSession: boolean;
  onShowHiddenVaultsSessionChange: (value: boolean) => void;
  /** The settings the lists' change is sent from. */
  driver: UnlockedFolderDriver;
  saved: AppSettings;
  here: HereDevice | null;
  dataFolderPath: string | null;
  unlockedLockedHint: string | null;
}

function renderAppSettingsSection(
  sectionId: AppSettingsSectionId,
  draft: AppSettings,
  patchDraft: <S extends keyof AppSettings>(section: S, patch: Partial<AppSettings[S]>) => void,
  context: SectionContext,
) {
  switch (sectionId) {
    case "language":
      return (
        <AppSettingsLanguageSection
          settings={draft.ui}
          onChange={(patch) => patchDraft("ui", patch)}
        />
      );
    case "themes":
      return <AppSettingsThemesSection theme={draft.ui.theme} choice={context.themeChoice} />;
    case "general":
      return (
        <AppSettingsGeneralSection
          settings={draft.ui}
          onChange={(patch) => patchDraft("ui", patch)}
        />
      );
    case "passwords":
      return (
        <AppSettingsPasswordsSection
          settings={draft.passwords}
          onChange={(patch) => patchDraft("passwords", patch)}
        />
      );
    case "unlocked_folders":
      return (
        <AppSettingsUnlockedFoldersSection
          driver={context.driver}
          settings={draft.unlocked_folders}
          saved={context.saved.unlocked_folders}
          here={context.here}
          dataFolderPath={context.dataFolderPath}
          lockedHint={context.unlockedLockedHint}
          onChange={(patch) => patchDraft("unlocked_folders", patch)}
        />
      );
    case "backup_folders":
      return (
        <AppSettingsBackupsSection
          settings={draft.backup_folders}
          saved={context.saved.backup_folders}
          here={context.here}
          dataFolderPath={context.dataFolderPath}
          onChange={(patch) => patchDraft("backup_folders", patch)}
        />
      );
    case "vault_list":
      return (
        <AppSettingsVaultListSection
          settings={draft.ui}
          onChange={(patch) => patchDraft("ui", patch)}
        />
      );
    case "groups":
      return (
        <AppSettingsGroupDragSection
          settings={draft.ui}
          onChange={(patch) => patchDraft("ui", patch)}
        />
      );
    case "logging":
      return (
        <AppSettingsLoggingSection
          settings={draft.logging}
          onChange={(patch) => patchDraft("logging", patch)}
        />
      );
    case "hidden_vaults":
      return (
        <AppSettingsHiddenVaultsSection
          alwaysShowHiddenVaults={draft.ui.always_show_hidden_vaults}
          onAlwaysShowHiddenVaultsChange={(always_show_hidden_vaults) =>
            patchDraft("ui", { always_show_hidden_vaults })
          }
          showHiddenVaultsSession={context.showHiddenVaultsSession}
          onShowHiddenVaultsSessionChange={context.onShowHiddenVaultsSessionChange}
        />
      );
    default:
      return null;
  }
}
