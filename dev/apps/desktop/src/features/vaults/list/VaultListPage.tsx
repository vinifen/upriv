import { AppSettingsModal, VaultRootDataFolderModal } from "@/features/system/settings";
import { VaultBackupsModal } from "@/features/vaults/backups";
import { CreateVaultModal } from "@/features/vaults/create";
import { FileManagerLayer } from "@/features/vaults/file-manager";
import { HelpModal } from "@/features/system/help";
import { SystemInfoModal } from "@/features/system/info";
import { LogsModal } from "@/features/system/logs";
import { VaultInfoModal } from "@/features/vaults/info";
import { VaultLifecycleLayer } from "@/features/vaults/lifecycle";
import { VaultSettingsModal } from "@/features/vaults/settings";
import { ImportBlockedModal } from "@/components/ImportBlockedModal";
import { AppShell } from "@/components/layout";
import { Button, Toast } from "@/components/ui";
import { appConfigEditAllowed } from "@upriv/shared";
import { useTranslation } from "@/i18n";
import { VaultListHeader } from "./header/VaultListHeader";
import { VaultListSectionHeader } from "./header/VaultListSectionHeader";
import { VaultGroupDeleteModal } from "./modals/VaultGroupDeleteModal";
import { VaultGroupSettingsModal } from "./modals/VaultGroupSettingsModal";
import { VaultGroupsModal } from "./modals/VaultGroupsModal";
import { VaultNoteModal } from "./modals/VaultNoteModal";
import { ExportVaultModal } from "./modals/ExportVaultModal";
import { ImportIntoVaultModal } from "./modals/ImportIntoVaultModal";
import { DeleteNowModal } from "@/components/DeleteNowModal";
import { VaultDeleteModal } from "./modals/VaultDeleteModal";
import { VaultGroupsInvalidBanner } from "./VaultGroupsInvalidBanner";
import { VaultList } from "./row/VaultList";
import { useVaultListScreen } from "./hooks/useVaultListScreen";

export function VaultListPage() {
  const screen = useVaultListScreen();
  const { t } = useTranslation();

  if (!screen.isReady) {
    return (
      <div
        className="flex min-h-screen items-center justify-center bg-background font-mono text-sm text-on-surface-variant"
        aria-busy="true"
      >
        {t("vault.list.loading")}
      </div>
    );
  }

  const {
    header,
    list,
    lifecycle,
    toast,
    importBlocked,
    note,
    backups,
    settings,
    groupSettings,
    groupDelete,
    appSettings,
    groupsModal,
    dataFolder,
    logs,
    help,
    systemInfo,
    vaultInfo,
    deleteVault,
    createVault,
    importDrop,
    importInto,
    exportVault,
  } = screen;

  return (
    <AppShell header={<VaultListHeader {...header} />} contentClassName="max-w-vault-list">
      <div
        className="relative min-h-[min(28rem,70vh)]"
        onDragEnter={importDrop.onDragEnter}
        onDragOver={importDrop.onDragOver}
        onDragLeave={importDrop.onDragLeave}
        onDrop={importDrop.onDrop}
      >
        {list.groupsSanitizeNotice ? (
          <div
            className="mb-4 flex flex-col gap-3 rounded-xl border border-outline-variant/50 bg-surface-container px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
            role="status"
          >
            <p className="text-sm text-on-surface-variant">
              {t("vault.group.sanitize_notice", {
                orphans: String(list.groupsSanitizeNotice.orphans),
                duplicates: String(list.groupsSanitizeNotice.duplicates),
              })}
            </p>
            <Button variant="ghost" size="sm" onClick={list.onDismissGroupsSanitizeNotice}>
              {t("vault.group.dismiss")}
            </Button>
          </div>
        ) : null}
        <VaultGroupsInvalidBanner
          visible={list.groupsInvalid}
          busy={list.groupsRepairBusy}
          onRepair={list.onRepairGroups}
          onDismiss={list.onDismissGroupsInvalid}
        />
        <VaultListSectionHeader
          sort={list.sort}
          onSortChange={list.onSortChange}
          viewMode={list.viewMode}
          onViewModeChange={list.onViewModeChange}
          search={list.search}
          onSearchChange={list.onSearchChange}
          onNewVault={list.onNewVault}
        />
        <VaultList
          rows={list.displayRows}
          pipelineListStatus={list.pipelineListStatus}
          allVaultsHidden={list.allVaultsHidden}
          searchNoMatches={list.searchNoMatches}
          viewMode={list.viewMode}
          canReorder={list.canReorder}
          vaultListShowDrag={list.vaultListShowDrag}
          vaultListAllowDragIntoGroup={list.vaultListAllowDragIntoGroup}
          draggingId={list.draggingId}
          dragOverId={list.dragOverId}
          dragPointer={list.dragPointer}
          pointerDrag={list.pointerDrag}
          onCreateFromScratch={list.onCreateFromScratch}
          onImportPackage={list.onImportPackage}
          onOpenBackups={list.onOpenBackups}
          onOpenNote={list.onOpenNote}
          onOpenVaultInfo={list.onOpenVaultInfo}
          onOpenSettings={list.onOpenSettings}
          onOpenDelete={list.onOpenDelete}
          onOpenGroupSettings={list.onOpenGroupSettings}
          onOpenGroupDelete={list.onOpenGroupDelete}
          onToggleGroupCollapsed={list.onToggleGroupCollapsed}
          onExportVault={list.onExportVault}
          onOpenImportInto={list.onOpenImportInto}
          onOpenFileManager={screen.openFromVault}
          onLockVault={list.onLockVault}
          onUnlockVault={list.onUnlockVault}
          onCloseNow={list.onCloseNow}
          onStopWork={list.onStopWork}
          onDeleteWork={list.onDeleteWork}
          onPlainRecordRetry={list.onPlainRecordRetry}
          onPlainRecordForget={list.onPlainRecordForget}
        />
        {importDrop.isImportDropActive ? (
          <div
            className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center rounded-2xl border-2 border-dashed border-primary/60 bg-primary/10"
            aria-hidden
          >
            <p className="px-4 text-center font-mono text-sm uppercase tracking-widest text-primary">
              {t("empty.drop_file_overlay")}
            </p>
          </div>
        ) : null}
      </div>
      <VaultLifecycleLayer {...lifecycle} />
      <Toast toast={toast.toast} onDismiss={toast.onDismiss} />
      <ImportBlockedModal {...importBlocked} />
      <VaultNoteModal
        vault={note.vault}
        open={note.open}
        onClose={note.onClose}
        onNoteChange={note.onNoteChange}
        saveHeld={note.saveHeld}
      />
      <VaultBackupsModal
        vault={backups.vault}
        open={backups.open}
        canSaveNow={backups.canSaveNow}
        saveJob={backups.saveJob}
        closeBackup={backups.closeBackup}
        onSaveNow={backups.onSaveNow}
        onStopSave={backups.onStopSave}
        onStopCloseBackup={backups.onStopCloseBackup}
        changeBackup={backups.changeBackup}
        onStopChangeBackup={backups.onStopChangeBackup}
        listRefreshToken={backups.listRefreshToken}
        onClose={backups.onClose}
        onCreateVaultFromBackup={backups.onCreateVaultFromBackup}
        exportFolder={backups.exportFolder}
        exportJob={backups.exportJob}
        onExport={backups.onExport}
        onExportBusy={backups.onExportBusy}
        onStopExport={backups.onStopExport}
        deleteAllowed={backups.deleteAllowed}
        deleteQueue={backups.deleteQueue}
        onDelete={backups.onDelete}
        onCancelDelete={backups.onCancelDelete}
        onDeleteNow={backups.onDeleteNow}
      />
      <VaultDeleteModal
        vault={deleteVault.vault}
        pipelineListStatus={list.pipelineListStatus}
        queue={deleteVault.queue}
        onClose={deleteVault.onClose}
        onDelete={deleteVault.onDelete}
        onCancel={deleteVault.onCancel}
      />
      <DeleteNowModal {...list.deleteNow} />
      <ImportIntoVaultModal
        vault={importInto.vault}
        pipelineListStatus={list.pipelineListStatus}
        job={importInto.job}
        retry={importInto.retry}
        onClose={importInto.onClose}
        onImport={importInto.onImport}
        onStop={importInto.onStop}
      />
      <ExportVaultModal
        vault={exportVault.vault}
        open={exportVault.open}
        running={exportVault.running}
        passwordError={exportVault.passwordError}
        folders={exportVault.folders}
        onClose={exportVault.onClose}
        onConfirm={exportVault.onConfirm}
        onStop={exportVault.onStop}
        onPasswordEdited={exportVault.onPasswordEdited}
      />
      <VaultSettingsModal
        vault={settings.vault}
        area={settings.area}
        open={settings.open}
        onClose={settings.onClose}
        pipelineListStatus={list.pipelineListStatus}
        onVaultSettingsSaved={settings.onVaultSettingsSaved}
        onPersistBusyChange={settings.onPersistBusyChange}
        onNotice={settings.onNotice}
        passwordJob={settings.passwordJob}
        passwordOutcome={settings.passwordOutcome}
        onChangePassword={settings.onChangePassword}
        onFinishPasswordChange={settings.onFinishPasswordChange}
        onStopPasswordChange={settings.onStopPasswordChange}
        unlockRamJob={settings.unlockRamJob}
        unlockRamOutcome={settings.unlockRamOutcome}
        onChangeKdf={settings.onChangeKdf}
        onStopUnlockRamChange={settings.onStopUnlockRamChange}
        storageJob={settings.storageJob}
        storageOutcome={settings.storageOutcome}
        onChangeStorage={settings.onChangeStorage}
        onStopStorageChange={settings.onStopStorageChange}
        groups={settings.groups}
        otherDisplayNames={settings.otherDisplayNames}
        onCommitGroupAssignment={settings.onCommitGroupAssignment}
      />
      <VaultGroupSettingsModal
        group={groupSettings.group}
        vaults={groupSettings.vaults}
        groups={groupSettings.groups}
        includeHidden={groupSettings.includeHidden}
        open={groupSettings.open}
        onClose={groupSettings.onClose}
        onSave={groupSettings.onSave}
        onBusyTimeout={groupSettings.onBusyTimeout}
      />
      <VaultGroupDeleteModal
        group={groupDelete.group}
        open={groupDelete.open}
        onClose={groupDelete.onClose}
        onDelete={groupDelete.onDelete}
        onBusyTimeout={groupDelete.onBusyTimeout}
      />
      <FileManagerLayer />
      <AppSettingsModal
        open={appSettings.open}
        onClose={appSettings.onClose}
        onDirtyChange={appSettings.onDirtyChange}
        onNotice={appSettings.onNotice}
        hasOpenVault={
          !appConfigEditAllowed("unlocked_folders", list.vaults, list.pipelineListStatus)
        }
        vaultName={(vaultId) =>
          list.vaults.find((vault) => vault.id === vaultId)?.displayName ?? vaultId
        }
      />
      <VaultGroupsModal
        open={groupsModal.open}
        vaults={groupsModal.vaults}
        groups={groupsModal.groups}
        includeHidden={groupsModal.includeHidden}
        onCreateGroup={groupsModal.onCreateGroup}
        onClose={groupsModal.onClose}
        onDirtyChange={groupsModal.onDirtyChange}
      />
      <VaultRootDataFolderModal
        open={dataFolder.open}
        onClose={dataFolder.onClose}
        onDirtyChange={dataFolder.onDirtyChange}
        vaultActivityBlocksChange={
          !appConfigEditAllowed("data_folder", list.vaults, list.pipelineListStatus)
        }
        exportControls={dataFolder.exportControls}
        onNotice={appSettings.onNotice}
      />
      <LogsModal open={logs.open} onClose={logs.onClose} />
      <HelpModal open={help.open} onClose={help.onClose} />
      <SystemInfoModal
        open={systemInfo.open}
        onClose={systemInfo.onClose}
        vaults={list.vaults}
        groups={list.groups}
      />
      <VaultInfoModal
        vault={vaultInfo.vault}
        open={vaultInfo.open}
        onClose={vaultInfo.onClose}
        groups={list.groups}
        pipelineListStatus={list.pipelineListStatus}
      />
      <CreateVaultModal
        open={createVault.open}
        existingVaultIds={createVault.existingVaultIds}
        existingOrders={createVault.existingOrders}
        existingDisplayNames={createVault.existingDisplayNames}
        groups={createVault.groups}
        initialDraft={createVault.initialDraft}
        initialStep={createVault.initialStep}
        onClose={createVault.onClose}
        onCreate={createVault.onCreate}
      />
    </AppShell>
  );
}
