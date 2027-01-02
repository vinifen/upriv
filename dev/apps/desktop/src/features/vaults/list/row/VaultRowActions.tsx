import { useCallback, useMemo } from "react";
import { useOsFolderReady, useToast } from "@upriv/shared/react";
import { Icon } from "@/components/icons";
import { DropdownMenu, IconButton, Toast } from "@/components/ui";
import { useAppSettingsContext } from "@/features/app/settings";
import { useTranslation } from "@/i18n";
import { isElectronRenderer } from "@/lib/invoke";
import { revealFailureKey } from "@/lib/revealInOs";
import { rpcRevealOsPath } from "@/lib/rpc";
import { useVaultFileSystemService, useVaultService } from "@/platform/services";
import {
  isVaultListRowUnlockTarget,
  resolveVaultListStatus,
  vaultCloseNowOffered,
  vaultDeleteNowOffered,
  vaultExportMenuShown,
  vaultImportIntoMenuShown,
  VAULT_SETTINGS_MENU_ICON,
  VAULT_SETTINGS_MENU_I18N,
  vaultRowControls,
  vaultSettingsMenuEntries,
  type VaultListItem,
  type OsFolderAnswer,
  type VaultSettingsAreaId,
} from "@upriv/shared";

interface VaultRowActionsProps {
  vault: VaultListItem;
  pipelineListStatus?: import("@upriv/shared").VaultPipelineListStatus;
  onOpenBackups: (vaultId: string) => void;
  onOpenVaultInfo: (vaultId: string) => void;
  onOpenSettings: (vaultId: string, area: VaultSettingsAreaId) => void;
  /** The Delete vault window, the last entry of the Settings menu. */
  onOpenDelete: (vaultId: string) => void;
  /** The Reset workspace window, offered while the vault is open. */
  onOpenResetWorkspace: (vaultId: string) => void;
  onExportVault: (vault: VaultListItem) => void;
  /** The Import into vault window, opened again while that vault's import runs. */
  onOpenImportInto: (vaultId: string) => void;
  onOpenFileManager: (vault: VaultListItem) => void;
  /** Block cards: stack ⋯ / settings to the right of the title. */
  layout?: "row" | "column";
  /** A narrow row (`vaultRowChrome` compact). */
  narrow?: boolean;
  /** When Unlock/Lock is off the row (compact chrome), keep it first in ⋯. */
  includeLockAction?: boolean;
  onLockVault?: (vault: VaultListItem) => void;
  onUnlockVault?: (vault: VaultListItem) => void;
  onCloseNow: (vault: VaultListItem) => void;
  /**
   * Continue (`now` false) or Delete now (`now` true): a delete of the vault
   * that did not finish, or the delete of the vault or of its backups that runs.
   */
  onDeleteWork: (vault: VaultListItem, now: boolean) => void;
}

export function VaultRowActions({
  vault,
  pipelineListStatus,
  onOpenBackups,
  onOpenVaultInfo,
  onOpenSettings,
  onOpenDelete,
  onOpenResetWorkspace,
  onExportVault,
  onOpenImportInto,
  onOpenFileManager,
  layout = "row",
  narrow = false,
  includeLockAction = false,
  onLockVault,
  onUnlockVault,
  onCloseNow,
  onDeleteWork,
}: VaultRowActionsProps) {
  const { t } = useTranslation();
  const { toast, show, dismiss } = useToast();
  const { settings } = useAppSettingsContext();
  const vaultService = useVaultService();
  const fileSystem = useVaultFileSystemService();
  const showVaultMore = settings.ui.vault_list_show_vault_more_button !== false;
  const showVaultSettings = settings.ui.vault_list_show_vault_settings_button !== false;
  const listStatus = resolveVaultListStatus(vault, pipelineListStatus);
  const isOpen = listStatus === "open";
  const canUnlock = isVaultListRowUnlockTarget(listStatus);
  const canUseOpenWorkspace = listStatus === "open";
  // Open unlocked folder shows only while core says the vault's folder is in
  // the OS; asked again each time the menu opens.
  const osFolder = useOsFolderReady(
    (vaultId, path) => fileSystem.osPath(vaultId, path),
    vault.id,
    canUseOpenWorkspace && isElectronRenderer(),
  );
  const showOsFileManager = canUseOpenWorkspace && osFolder.ready;
  const canExport = vaultService.canExportVault && vaultExportMenuShown(vault, pipelineListStatus);
  const canImportInto =
    vaultService.canImportInto && vaultImportIntoMenuShown(vault, pipelineListStatus);
  const controls = vaultRowControls(vault, pipelineListStatus);
  const closeNowOffered = vaultCloseNowOffered(listStatus, vault.id, pipelineListStatus);
  const deleteNowOffered = vaultDeleteNowOffered(vault, listStatus, pipelineListStatus);

  const stacked = layout === "column";
  const actionBtnProps = {
    size: stacked ? ("sm" as const) : narrow ? ("row-narrow" as const) : ("row" as const),
    variant: "row-action" as const,
  };
  const actionIconSize = stacked ? 18 : 20;

  /** Reveal the vault's folder in the OS. A folder gone meanwhile only hides the item. */
  const { recheck: recheckOsFolder } = osFolder;
  const openOsMount = useCallback(async () => {
    let answer: OsFolderAnswer;
    try {
      answer = await fileSystem.osPath(vault.id, "/");
    } catch {
      show(t("modal.file_manager.toast.open_system_failed"));
      return;
    }
    if (answer.state !== "ready") {
      recheckOsFolder();
      return;
    }
    const osPath = answer.osPath;
    const failure = await revealFailureKey(() => rpcRevealOsPath(osPath));
    if (failure) show(t(failure));
  }, [fileSystem, recheckOsFolder, show, t, vault.id]);

  const settingsItems = useMemo(
    () =>
      vaultSettingsMenuEntries(vault, pipelineListStatus).map(({ id, more }) => ({
        id,
        label: t(VAULT_SETTINGS_MENU_I18N[id]),
        icon: <Icon name={VAULT_SETTINGS_MENU_ICON[id]} size={18} />,
        danger: id === "delete",
        disabled: controls.settingsGearBlocked,
        more,
        onSelect: () => {
          if (controls.settingsGearBlocked) return;
          window.requestAnimationFrame(() => {
            if (id === "delete") onOpenDelete(vault.id);
            else if (id === "reset_workspace") onOpenResetWorkspace(vault.id);
            else onOpenSettings(vault.id, id);
          });
        },
      })),
    [
      controls.settingsGearBlocked,
      onOpenDelete,
      onOpenResetWorkspace,
      onOpenSettings,
      pipelineListStatus,
      t,
      vault,
    ],
  );

  const vaultInfoItem = useMemo(
    () => ({
      id: "vault-info",
      label: t("action.vault_info"),
      icon: <Icon name="info" size={18} />,
      disabled: controls.moreMenuBlocked,
      onSelect: () => {
        window.requestAnimationFrame(() => onOpenVaultInfo(vault.id));
      },
    }),
    [controls.moreMenuBlocked, onOpenVaultInfo, t, vault.id],
  );

  const moreItems = useMemo(
    () => [
      ...(includeLockAction && (isOpen || canUnlock)
        ? [
            {
              id: isOpen ? "lock" : "unlock",
              label: isOpen ? t("action.lock") : t("action.unlock"),
              icon: <Icon name={isOpen ? "lock" : "lock-open"} size={18} />,
              disabled: controls.moreMenuBlocked,
              onSelect: () => {
                window.requestAnimationFrame(() => {
                  if (isOpen) onLockVault?.(vault);
                  else onUnlockVault?.(vault);
                });
              },
            },
          ]
        : []),
      ...(canUseOpenWorkspace
        ? [
            {
              id: "open_upriv",
              label: t("action.open_upriv"),
              icon: <Icon name="file-manager" size={18} />,
              disabled: controls.moreMenuBlocked,
              onSelect: () => {
                window.requestAnimationFrame(() => onOpenFileManager(vault));
              },
            },
            ...(showOsFileManager
              ? [
                  {
                    id: "open_os",
                    label: t("action.open_unlocked_folder"),
                    icon: <Icon name="folder" size={18} />,
                    disabled: controls.moreMenuBlocked,
                    onSelect: () => {
                      window.requestAnimationFrame(() => void openOsMount());
                    },
                  },
                ]
              : []),
          ]
        : []),
      ...(canExport
        ? [
            {
              id: "export",
              label: t("action.export_vault"),
              icon: <Icon name="download" size={18} />,
              disabled: controls.moreMenuBlocked,
              onSelect: () => {
                window.requestAnimationFrame(() => onExportVault(vault));
              },
            },
          ]
        : []),
      ...(canImportInto
        ? [
            {
              id: "import-into",
              label: t("action.import_into"),
              icon: <Icon name="add" size={18} />,
              disabled: controls.moreMenuBlocked,
              onSelect: () => {
                window.requestAnimationFrame(() => onOpenImportInto(vault.id));
              },
            },
          ]
        : []),
      {
        id: "backups",
        label: t("action.backups"),
        icon: <Icon name="archive" size={18} />,
        disabled: controls.moreMenuBlocked,
        onSelect: () => {
          window.requestAnimationFrame(() => onOpenBackups(vault.id));
        },
      },
      ...(isOpen || closeNowOffered
        ? [
            {
              id: "close-now",
              label: t("action.lock_now"),
              icon: <Icon name="lock" size={18} />,
              onSelect: () => {
                window.requestAnimationFrame(() => onCloseNow(vault));
              },
            },
          ]
        : []),
      ...(deleteNowOffered
        ? [
            {
              id: "delete-now",
              label: t("action.delete_now"),
              icon: <Icon name="trash" size={18} />,
              onSelect: () => {
                window.requestAnimationFrame(() => onDeleteWork(vault, true));
              },
            },
          ]
        : []),
      vaultInfoItem,
    ],
    [
      controls.moreMenuBlocked,
      canExport,
      canImportInto,
      canUnlock,
      canUseOpenWorkspace,
      closeNowOffered,
      deleteNowOffered,
      showOsFileManager,
      includeLockAction,
      isOpen,
      onCloseNow,
      onDeleteWork,
      onExportVault,
      onLockVault,
      onOpenBackups,
      onOpenImportInto,
      onOpenFileManager,
      openOsMount,
      onUnlockVault,
      t,
      vault,
      vaultInfoItem,
    ],
  );

  if (!showVaultMore && !showVaultSettings) return null;
  // A newer Upriv's file leaves the row only Info.
  const shownMoreItems = controls.tooNew ? [vaultInfoItem] : moreItems;
  const showSettingsMenu = showVaultSettings && settingsItems.length > 0;

  return (
    <div
      className={
        stacked
          ? "flex h-full flex-col items-center justify-between text-on-surface-variant"
          : "flex items-center gap-1 text-on-surface-variant"
      }
    >
      {showVaultMore ? (
        <DropdownMenu
          label={t("app.menu.more")}
          align="right"
          onOpen={recheckOsFolder}
          trigger={
            <IconButton
              data-row-menu-trigger
              label={t("app.menu.more")}
              {...actionBtnProps}
              disabled={controls.moreMenuBlocked && !closeNowOffered && !deleteNowOffered}
            >
              <Icon name="more-horizontal" size={actionIconSize} />
            </IconButton>
          }
          items={shownMoreItems}
        />
      ) : null}
      {showSettingsMenu ? (
        <DropdownMenu
          label={t("action.settings")}
          align="right"
          trigger={
            <IconButton
              label={t("action.settings")}
              {...actionBtnProps}
              disabled={controls.settingsGearBlocked}
            >
              <Icon name="settings" size={actionIconSize} />
            </IconButton>
          }
          items={settingsItems}
        />
      ) : null}
      <Toast toast={toast} onDismiss={dismiss} />
    </div>
  );
}
