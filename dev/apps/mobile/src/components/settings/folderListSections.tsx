import { useCallback } from "react";
import { StyleSheet, View } from "react-native";
import {
  APP_BACKUP_LIST,
  APP_UNLOCKED_LIST,
  ENCRYPTED_FOLDER_SWITCHES,
  VAULT_BACKUP_LIST,
  VAULT_UNLOCKED_LIST,
  besideFolder,
  dataFolderBackupsFolder,
  folderStatusLine,
  inheritedUse,
  type AppBackupFolders,
  type AppUnlockedFolders,
  type DeviceGroups,
  type FolderRow,
  type HereDevice,
  type InheritedUse,
  type VaultBackupChoice,
  type VaultUnlockedChoice,
  type VaultUnlockedFolder,
} from "@upriv/shared";
import {
  useDataFolderPath,
  useFolderListUse,
  type UseFolderListUseOptions,
} from "@upriv/shared/react";
import {
  FolderList,
  StatusLine,
  shownPath,
  type FixedChoiceOption,
} from "@/components/folder-list";
import { PolicyRadioOption } from "@/components/settings/PolicyRadioOption";
import { FieldHint, FieldLabel, RadioGroup, SwitchRow } from "@/components/settings/settingsFields";
import { useTranslation } from "@/i18n";
import { useFolderListService, useDataFolderService } from "@/platform/services";
import { spacing } from "@/theme/tokens";

/**
 * An unlocked folder or backup list as this phone sees it now
 * (`useFolderListUse`), with what its `FolderList` shows of it: each row's
 * status line.
 */
function useListOnScreen<F extends string, A extends string = never>(
  options: Omit<UseFolderListUseOptions<F, A>, "service">,
) {
  const { t } = useTranslation();
  const service = useFolderListService();
  const use = useFolderListUse({ ...options, service });
  return {
    ...use,
    renderStatus: (path: string) => {
      const status = use.statusOf(path);
      // A check that could not run leaves the row with no status line.
      return status === undefined ? null : (
        <StatusLine line={folderStatusLine(status, options.list, t)} />
      );
    },
  };
}

/** As App settings in a vault's list: the app's first folder, and the one in use behind it. */
function inheritOption(
  title: string,
  { description, now, folder }: InheritedUse,
): FixedChoiceOption<"inherit"> {
  return {
    choice: "inherit",
    title,
    description,
    folder: shownFolder(folder),
    status: now ? <StatusLine line={{ tone: "ok", text: now }} /> : null,
  };
}

/** A folder of this phone: a storage-access grant from the system picker. */
function usePickFolder() {
  const { t } = useTranslation();
  const dataFolder = useDataFolderService();
  return useCallback(
    (initial: string | null = null) =>
      dataFolder.pickFolder(initial, t("modal.app_settings.action.choose_folder")),
    [t, dataFolder],
  );
}

/**
 * The folders the fixed choices stand for on this phone, named as the Files
 * app names them; `null` until the data folder in use answers.
 */
function useFixedFolders(here: HereDevice | null, vaultId: string | null) {
  const dataFolderPath = useDataFolderPath(useDataFolderService(), useTranslation().locale);
  if (!here || !dataFolderPath) return { beside: null, dataFolderBackups: null };
  return {
    beside: besideFolder(here.system, dataFolderPath),
    dataFolderBackups: dataFolderBackupsFolder(here.system, dataFolderPath, vaultId),
  };
}

/** A folder as a fixed choice shows it. */
function shownFolder(folder: string | null): string | null {
  return folder ? shownPath(folder) : null;
}

/**
 * Where open vaults' files appear on this phone for every vault that follows
 * the app's list. A phone mounts no encrypted vault's folder: its switch
 * shows, unavailable, and only plain-text vaults use the folders.
 */
export function AppUnlockedFoldersSection({
  settings,
  saved,
  here,
  lockedHint = null,
  onChange,
}: {
  settings: AppUnlockedFolders;
  /** As loaded: a row loaded as it is keeps its path unchecked. */
  saved: AppUnlockedFolders;
  here: HereDevice | null;
  /** Why this device's group cannot change now (a vault is open); `null` when it can. */
  lockedHint?: string | null;
  onChange: (patch: Partial<AppUnlockedFolders>) => void;
}) {
  const { t } = useTranslation();
  const list = useListOnScreen({
    list: "unlocked_folder",
    groups: settings.devices,
    saved: saved.devices,
    policy: APP_UNLOCKED_LIST,
    here,
    vaultId: null,
  });
  const pickFolder = usePickFolder();
  const folders = useFixedFolders(here, null);
  return (
    <View style={styles.fields}>
      <View style={styles.fieldGroup}>
        <FieldLabel disabled>
          {t("modal.app_settings.field.unlocked_folders.when_encrypted")}
        </FieldLabel>
        <FieldHint disabled>{t("modal.vault_settings.field.unlocked_folder.phone")}</FieldHint>
        <RadioGroup>
          {(["on", "off"] as const).map((value) => (
            <PolicyRadioOption
              key={value}
              value={value}
              checked={settings.when_encrypted === (value === "on")}
              disabled
              title={t(`modal.vault_settings.option.unlocked_folder.when_encrypted.${value}`)}
              description={t(
                `modal.vault_settings.option.unlocked_folder.when_encrypted.${value}_app_desc`,
              )}
              onSelect={() => undefined}
            />
          ))}
        </RadioGroup>
      </View>
      <View style={styles.fieldGroup}>
        <FieldLabel>{t("modal.app_settings.field.unlocked_folders.list")}</FieldLabel>
        <FieldHint>{t("modal.app_settings.field.unlocked_folders.list_help")}</FieldHint>
        <FolderList
          label={t("modal.app_settings.field.unlocked_folders.list")}
          policy={APP_UNLOCKED_LIST}
          groups={settings.devices}
          saved={saved.devices}
          here={here}
          lockedHint={lockedHint}
          fixed={[
            {
              choice: "beside_data_folder",
              title: t("folder_list.choice.beside_data_folder"),
              description: t("modal.app_settings.field.unlocked_folders.beside_desc"),
              folder: shownFolder(folders.beside),
            },
          ]}
          renderStatus={list.renderStatus}
          rowState={list.rowState}
          nameOf={list.nameOf}
          onCheckAgain={list.checkAgain}
          sessionOnly={list.sessionOnly}
          pendingSession={list.pendingSession}
          sessionFailed={list.sessionFailed}
          onReorder={list.preserveSession}
          onSession={list.selectSession}
          used={list.used}
          leads={list.leads}
          usedBadge="next_unlock"
          pickFolder={pickFolder}
          onChange={(devices) => onChange({ devices })}
        />
      </View>
    </View>
  );
}

/** Where backups go on this phone for every vault that follows the app's list. */
export function AppBackupsSection({
  settings,
  saved,
  here,
  onChange,
}: {
  settings: AppBackupFolders;
  saved: AppBackupFolders;
  here: HereDevice | null;
  onChange: (patch: Partial<AppBackupFolders>) => void;
}) {
  const { t } = useTranslation();
  const list = useListOnScreen({
    list: "backup_folder",
    groups: settings.devices,
    saved: saved.devices,
    policy: APP_BACKUP_LIST,
    here,
    vaultId: null,
  });
  const pickFolder = usePickFolder();
  const folders = useFixedFolders(here, null);
  return (
    <View style={styles.fields}>
      <FieldHint>{t("modal.app_settings.section.backup_folders_intro")}</FieldHint>
      <FolderList
        label={t("modal.app_settings.section.backup_folders")}
        policy={APP_BACKUP_LIST}
        groups={settings.devices}
        saved={saved.devices}
        here={here}
        fixed={[
          {
            choice: "default",
            title: t("folder_list.choice.default"),
            description: t("modal.vault_settings.field.backup.folder_data_desc"),
            folder: shownFolder(folders.dataFolderBackups),
          },
        ]}
        renderStatus={list.renderStatus}
        rowState={list.rowState}
        nameOf={list.nameOf}
        onCheckAgain={list.checkAgain}
        sessionOnly={list.sessionOnly}
        pendingSession={list.pendingSession}
        sessionFailed={list.sessionFailed}
        onReorder={list.preserveSession}
        onSession={list.selectSession}
        used={list.used}
        leads={list.leads}
        pickFolder={pickFolder}
        onChange={(devices) => onChange({ devices })}
      />
    </View>
  );
}

/**
 * The vault's unlocked folder on this phone: the encrypted switch (one for
 * every device, unavailable on a phone) and this phone's folders.
 */
export function VaultUnlockedFolderSection({
  settings,
  saved,
  here,
  vaultId,
  appUnlocked,
  plaintext,
  lockedHint = null,
  confirmLockedHint = null,
  onChange,
}: {
  settings: VaultUnlockedFolder;
  /** This list as loaded; empty for a vault being created. */
  saved: DeviceGroups<VaultUnlockedChoice>;
  here: HereDevice | null;
  /** The vault's id; `null` while it is being created. */
  vaultId: string | null;
  /** The app's unlocked folders: what As App settings means here. */
  appUnlocked: AppUnlockedFolders;
  /** A plain-text vault writes its files there: its switch shows, unavailable. */
  plaintext: boolean;
  lockedHint?: string | null;
  confirmLockedHint?: string | null;
  onChange: (patch: Partial<VaultUnlockedFolder>) => void;
}) {
  const { t } = useTranslation();
  const list = useListOnScreen({
    list: "unlocked_folder",
    groups: settings.devices,
    saved,
    policy: VAULT_UNLOCKED_LIST,
    here,
    vaultId,
    app: { groups: appUnlocked.devices, policy: APP_UNLOCKED_LIST },
  });
  const pickFolder = usePickFolder();
  const hereId = here?.id ?? null;
  // Core keeps a saved row while a vault is open in its folder: it may not
  // go or change its folder then.
  const savedRows = hereId ? (saved[hereId]?.rows ?? []) : [];
  const rowInUse = (row: FolderRow) =>
    savedRows.some((old) => old.number === row.number && old.path.trim() === row.path.trim()) &&
    list.openIn(row.path).length > 0;
  const folders = useFixedFolders(here, vaultId);
  const inherited = inheritedUse(
    { groups: list.appGroups, policy: APP_UNLOCKED_LIST, used: list.appUsed },
    hereId,
    () => folders.beside,
    t,
  );
  return (
    <View style={styles.fields}>
      <View style={styles.fieldGroup}>
        <FieldLabel disabled>
          {t("modal.vault_settings.field.unlocked_folder.when_encrypted")}
        </FieldLabel>
        <FieldHint disabled>
          {t(
            plaintext
              ? "modal.vault_settings.field.unlocked_folder.plain"
              : "modal.vault_settings.field.unlocked_folder.phone",
          )}
        </FieldHint>
        <RadioGroup>
          {ENCRYPTED_FOLDER_SWITCHES.map((value) => (
            <PolicyRadioOption
              key={value}
              value={value}
              checked={settings.when_encrypted === value}
              disabled
              title={t(`modal.vault_settings.option.unlocked_folder.when_encrypted.${value}`, {
                state: t(
                  appUnlocked.when_encrypted
                    ? "modal.vault_settings.option.unlocked_folder.when_encrypted.on"
                    : "modal.vault_settings.option.unlocked_folder.when_encrypted.off",
                ),
              })}
              description={t(
                `modal.vault_settings.option.unlocked_folder.when_encrypted.${value}_desc`,
              )}
              onSelect={() => undefined}
            />
          ))}
        </RadioGroup>
      </View>
      <View style={styles.fieldGroup}>
        <FieldLabel>{t("modal.vault_settings.field.unlocked_folder.list")}</FieldLabel>
        <FieldHint>
          {t(
            plaintext
              ? "modal.vault_settings.field.unlocked_folder.list_help_plain"
              : "modal.vault_settings.field.unlocked_folder.list_help",
          )}
        </FieldHint>
        <FolderList
          label={t("modal.vault_settings.field.unlocked_folder.list")}
          policy={VAULT_UNLOCKED_LIST}
          groups={settings.devices}
          saved={saved}
          here={here}
          lockedHint={lockedHint}
          fixed={[inheritOption(t("folder_list.choice.inherit"), inherited)]}
          renderStatus={list.renderStatus}
          rowState={list.rowState}
          nameOf={list.nameOf}
          onCheckAgain={list.checkAgain}
          // A phone mounts no encrypted vault's folder, so only a plain-text vault uses one.
          sessionOnly={list.sessionOnly}
          pendingSession={list.pendingSession}
          sessionFailed={list.sessionFailed}
          onReorder={list.preserveSession}
          onSession={list.selectSession}
          used={plaintext ? list.used : null}
          leads={plaintext ? list.leads : null}
          usedBadge="next_unlock"
          markUnsaved={vaultId !== null}
          rowInUse={rowInUse}
          pickFolder={pickFolder}
          onChange={(devices) => onChange({ devices })}
        />
      </View>
      {vaultId !== null ? (
        <SwitchRow
          label={t("modal.vault_settings.field.unlocked_folder.confirm_changes")}
          hint={
            confirmLockedHint
              ? confirmLockedHint
              : t("modal.vault_settings.field.unlocked_folder.confirm_changes_help")
          }
          value={settings.confirm_changes}
          disabled={confirmLockedHint !== null}
          onValueChange={(confirm_changes) => onChange({ confirm_changes })}
        />
      ) : null}
    </View>
  );
}

/** The vault's backup folders on this phone, under the backup switches. */
export function VaultBackupFolderField({
  devices,
  saved,
  here,
  vaultId,
  appBackups,
  onChange,
}: {
  devices: DeviceGroups<VaultBackupChoice>;
  saved: DeviceGroups<VaultBackupChoice>;
  here: HereDevice | null;
  vaultId: string | null;
  appBackups: AppBackupFolders;
  onChange: (devices: DeviceGroups<VaultBackupChoice>) => void;
}) {
  const { t } = useTranslation();
  const list = useListOnScreen({
    list: "backup_folder",
    groups: devices,
    saved,
    policy: VAULT_BACKUP_LIST,
    here,
    vaultId,
    app: { groups: appBackups.devices, policy: APP_BACKUP_LIST },
  });
  const pickFolder = usePickFolder();
  const folders = useFixedFolders(here, vaultId);
  const inherited = inheritedUse(
    { groups: list.appGroups, policy: APP_BACKUP_LIST, used: list.appUsed },
    here?.id ?? null,
    () => folders.dataFolderBackups,
    t,
  );
  return (
    <View style={styles.fields}>
      <FieldLabel>{t("modal.vault_settings.field.backup.folder")}</FieldLabel>
      <FieldHint>{t("modal.vault_settings.field.backup.folder_help")}</FieldHint>
      <FolderList
        label={t("modal.vault_settings.field.backup.folder")}
        policy={VAULT_BACKUP_LIST}
        groups={devices}
        saved={saved}
        here={here}
        fixed={[
          inheritOption(t("folder_list.choice.inherit"), inherited),
          {
            choice: "default",
            title: t("folder_list.choice.default"),
            description: t("modal.vault_settings.field.backup.folder_data_desc"),
            folder: shownFolder(folders.dataFolderBackups),
          },
        ]}
        renderStatus={list.renderStatus}
        rowState={list.rowState}
        nameOf={list.nameOf}
        onCheckAgain={list.checkAgain}
        sessionOnly={list.sessionOnly}
        pendingSession={list.pendingSession}
        sessionFailed={list.sessionFailed}
        onReorder={list.preserveSession}
        onSession={list.selectSession}
        used={list.used}
        leads={list.leads}
        markUnsaved={vaultId !== null}
        pickFolder={pickFolder}
        onChange={onChange}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  fields: { gap: spacing.md },
  fieldGroup: { gap: spacing.xs },
});
