import { useCallback } from "react";
import { View } from "react-native";
import { useOsFolderReady, useToast } from "@upriv/shared/react";
import {
  isVaultListRowUnlockTarget,
  resolveVaultListStatus,
  storageModeIsPlaintext,
  vaultCloseNowOffered,
  vaultDeleteNowOffered,
  vaultExportMenuShown,
  vaultImportIntoMenuShown,
  VAULT_SETTINGS_MENU_ICON,
  VAULT_SETTINGS_MENU_I18N,
  vaultRowControls,
  vaultSettingsMenuEntries,
  type VaultListItem,
  type VaultSettingsAreaId,
} from "@upriv/shared";
import { DropdownMenu, FloatingToast, IconButton, type DropdownMenuItem } from "@/components/ui";
import { useAppSettingsContext } from "@/features/system/settings";
import { useTranslation } from "@/i18n";
import { mobileErrorI18nKey } from "@/lib/errorMessages";
import { revealInOsFileManager } from "@/lib/revealInFileManager";
import { useVaultFileSystemService, useVaultService } from "@/platform/services";
import { radii } from "@/theme/tokens";

const rowIconStyle = {
  width: 44,
  height: 44,
  minWidth: 44,
  minHeight: 44,
  borderRadius: radii.md,
  padding: 0,
};

/** On a narrow row they leave the width to the name and the date. */
const narrowRowIconStyle = { ...rowIconStyle, width: 36, minWidth: 36 };

const columnIconStyle = {
  width: 36,
  height: 36,
  minWidth: 36,
  minHeight: 36,
  borderRadius: radii.md,
  padding: 0,
};

interface VaultRowActionsProps {
  vault: VaultListItem;
  pipelineListStatus?: import("@upriv/shared").VaultPipelineListStatus;
  includeLockAction?: boolean;
  onOpenBackups: (vault: VaultListItem) => void;
  onOpenVaultInfo: (vault: VaultListItem) => void;
  onOpenResetWorkspace: (vault: VaultListItem) => void;
  onOpenSettings: (vault: VaultListItem, area: VaultSettingsAreaId) => void;
  /** The Delete vault window, the last entry of the Settings menu. */
  onOpenDelete: (vault: VaultListItem) => void;
  onExportVault: (vault: VaultListItem) => void;
  /** Import: the Import into vault window, or the import into it that runs. */
  onOpenImportInto: (vault: VaultListItem) => void;
  onOpenFileManager: (vault: VaultListItem) => void;
  onLockVault: (vault: VaultListItem) => void;
  onUnlockVault: (vault: VaultListItem) => void;
  onCloseNow: (vault: VaultListItem) => void;
  /**
   * Continue (`now` false) or Delete now (`now` true): a delete of the vault
   * that did not finish, or the delete of the vault or of its backups that runs.
   */
  onDeleteWork: (vault: VaultListItem, now: boolean) => void;
  /** Block cards: stack ⋯ / settings to the right of the title. */
  layout?: "row" | "column";
  /** The row has no room to spare: its buttons stand closer together. */
  narrow?: boolean;
}

export function VaultRowActions({
  vault,
  pipelineListStatus,
  includeLockAction = false,
  onOpenBackups,
  onOpenVaultInfo,
  onOpenResetWorkspace,
  onOpenSettings,
  onOpenDelete,
  onExportVault,
  onOpenImportInto,
  onOpenFileManager,
  onLockVault,
  onUnlockVault,
  onCloseNow,
  onDeleteWork,
  layout = "row",
  narrow = false,
}: VaultRowActionsProps) {
  const { t } = useTranslation();
  const { settings } = useAppSettingsContext();
  const vaultService = useVaultService();
  const fs = useVaultFileSystemService();
  const { toast, show, dismiss } = useToast();
  const showVaultMore = settings.ui.vault_list_show_vault_more_button !== false;
  const showVaultSettings = settings.ui.vault_list_show_vault_settings_button !== false;
  const listStatus = resolveVaultListStatus(vault, pipelineListStatus);
  const isOpen = listStatus === "open";
  const canUnlock = isVaultListRowUnlockTarget(listStatus);
  const canUseOpenWorkspace = listStatus === "open";
  // A phone mounts no encrypted vault's folder: only a plain-text vault has
  // one, and Open unlocked folder shows only while core says it is there.
  const osFolder = useOsFolderReady(
    (vaultId, path) => fs.osPath(vaultId, path),
    vault.id,
    canUseOpenWorkspace && storageModeIsPlaintext(vault.storageMode),
  );
  const showOsFileManager = canUseOpenWorkspace && osFolder.ready;
  const { recheck: recheckOsFolder } = osFolder;
  /** Reveal the vault's folder in the Files app. A folder gone meanwhile only hides the item. */
  const openOsMount = useCallback(() => {
    void fs
      .osPath(vault.id, "/")
      .then((answer) => {
        if (answer.state === "ready") return revealInOsFileManager(answer.osPath);
        recheckOsFolder();
      })
      .catch((error: unknown) => {
        show(t(mobileErrorI18nKey(error, "modal.file_manager.toast.open_system_failed")));
      });
  }, [fs, recheckOsFolder, show, t, vault.id]);
  const controls = vaultRowControls(vault, pipelineListStatus);
  const canExport = vaultService.canExportVault && vaultExportMenuShown(vault, pipelineListStatus);
  const canImportInto =
    vaultService.canImportInto && vaultImportIntoMenuShown(vault, pipelineListStatus);
  const settingsEntries = vaultSettingsMenuEntries(vault, pipelineListStatus);
  const closeNowOffered = vaultCloseNowOffered(listStatus, vault.id, pipelineListStatus);
  const deleteNowOffered = vaultDeleteNowOffered(vault, listStatus, pipelineListStatus);

  const stacked = layout === "column";
  const iconStyle = stacked ? columnIconStyle : narrow ? narrowRowIconStyle : rowIconStyle;
  const iconSize = stacked ? 18 : 20;

  if (!showVaultMore && !showVaultSettings) return null;

  const settingsItems = settingsEntries.map(({ id, more }): DropdownMenuItem => ({
    id,
    label: t(VAULT_SETTINGS_MENU_I18N[id]),
    icon: VAULT_SETTINGS_MENU_ICON[id],
    danger: id === "delete",
    disabled: controls.settingsGearBlocked,
    more,
    onSelect: () => {
      if (id === "delete") onOpenDelete(vault);
      else if (id === "reset_workspace") onOpenResetWorkspace(vault);
      else onOpenSettings(vault, id);
    },
  }));

  const infoItem: DropdownMenuItem = {
    id: "vault-info",
    label: t("action.vault_info"),
    icon: "info",
    disabled: controls.moreMenuBlocked,
    onSelect: () => onOpenVaultInfo(vault),
  };
  const moreItems: DropdownMenuItem[] = [];
  if (includeLockAction && (isOpen || canUnlock)) {
    moreItems.push({
      id: isOpen ? "lock" : "unlock",
      label: isOpen ? t("action.lock") : t("action.unlock"),
      icon: isOpen ? "lock" : "lock-open",
      disabled: controls.moreMenuBlocked,
      onSelect: () => (isOpen ? onLockVault(vault) : onUnlockVault(vault)),
    });
  }
  if (canUseOpenWorkspace) {
    moreItems.push({
      id: "open_upriv",
      label: t("action.open_upriv"),
      icon: "file-manager",
      disabled: controls.moreMenuBlocked,
      onSelect: () => onOpenFileManager(vault),
    });
  }
  if (showOsFileManager) {
    moreItems.push({
      id: "open_os",
      label: t("action.open_unlocked_folder"),
      icon: "folder",
      disabled: controls.moreMenuBlocked,
      onSelect: openOsMount,
    });
  }
  if (canExport) {
    moreItems.push({
      id: "export",
      label: t("action.export_vault"),
      icon: "download",
      disabled: controls.moreMenuBlocked,
      onSelect: () => onExportVault(vault),
    });
  }
  if (canImportInto) {
    moreItems.push({
      id: "import-into",
      label: t("action.import_into"),
      icon: "add",
      disabled: controls.moreMenuBlocked,
      onSelect: () => onOpenImportInto(vault),
    });
  }
  moreItems.push({
    id: "backups",
    label: t("action.backups"),
    icon: "archive",
    disabled: controls.moreMenuBlocked,
    onSelect: () => onOpenBackups(vault),
  });
  if (isOpen || closeNowOffered) {
    moreItems.push({
      id: "close-now",
      label: t("action.lock_now"),
      icon: "lock",
      onSelect: () => onCloseNow(vault),
    });
  }
  if (deleteNowOffered) {
    moreItems.push({
      id: "delete-now",
      label: t("action.delete_now"),
      icon: "trash",
      onSelect: () => onDeleteWork(vault, true),
    });
  }
  moreItems.push(infoItem);

  return (
    <View
      style={{
        flexDirection: stacked ? "column" : "row",
        alignItems: "center",
        justifyContent: stacked ? "space-between" : "center",
        alignSelf: stacked ? "stretch" : undefined,
        gap: stacked ? 0 : 4,
      }}
    >
      {showVaultMore ? (
        <DropdownMenu
          label={t("app.menu.more")}
          align="right"
          minWidth={220}
          trigger={
            <IconButton
              label={t("app.menu.more")}
              icon="more-horizontal"
              size={iconSize}
              disabled={controls.moreMenuBlocked && !closeNowOffered && !deleteNowOffered}
              style={iconStyle}
            />
          }
          // A newer Upriv's file leaves the row only Info.
          items={controls.tooNew ? [infoItem] : moreItems}
        />
      ) : null}
      {showVaultSettings && settingsItems.length > 0 ? (
        <DropdownMenu
          label={t("action.settings")}
          align="right"
          minWidth={220}
          trigger={
            <IconButton
              label={t("action.settings")}
              icon="settings"
              size={iconSize}
              disabled={controls.settingsGearBlocked}
              style={iconStyle}
            />
          }
          items={settingsItems}
        />
      ) : null}
      <FloatingToast toast={toast} onDismiss={dismiss} />
    </View>
  );
}
