import { DataFolderModal } from "@/features/app/data-folder";
import { AppSettingsModal } from "@/features/app/settings";
import { VaultBackupsModal } from "@/features/vaults/backups";
import { CreateVaultModal } from "@/features/vaults/create";
import { FileManagerLayer } from "@/features/vaults/file-manager";
import { HelpModal } from "@/features/app/help";
import { AppInfoModal } from "@/features/app/info";
import { LogsModal } from "@/features/app/logs";
import { VaultInfoModal } from "@/features/vaults/info";
import { VaultLifecycleLayer } from "@/features/vaults/lifecycle";
import { VaultSettingsModal } from "@/features/vaults/settings";
import { ImportBlockedModal } from "@/components/ImportBlockedModal";
import { AppShell } from "@/components/layout";
import { Toast } from "@/components/ui";
import { appEditAllowed } from "@upriv/shared";
import { useTranslation } from "@/i18n";
import { OverwriteModal } from "./modals/OverwriteModal";
import { VaultListHeader } from "./header/VaultListHeader";
import { VaultListSectionHeader } from "./header/VaultListSectionHeader";
import { VaultGroupDeleteModal } from "./modals/VaultGroupDeleteModal";
import { VaultGroupSettingsModal } from "./modals/VaultGroupSettingsModal";
import { VaultGroupsModal } from "./modals/VaultGroupsModal";
import { ExportVaultModal } from "./modals/ExportVaultModal";
import { ImportIntoVaultModal } from "./modals/ImportIntoVaultModal";
import { DeleteNowModal } from "@/components/DeleteNowModal";
import { ResetWorkspaceModal } from "./modals/ResetWorkspaceModal";
import { VaultDeleteModal } from "./modals/VaultDeleteModal";
import { VaultList } from "./row/VaultList";
import { VaultListDataFolderNotice } from "./VaultListDataFolderNotice";
import { VaultListNotices } from "./VaultListNotices";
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
    backups,
    settings,
    groupSettings,
    groupDelete,
    appSettings,
    groupsModal,
    dataFolder,
    logs,
    help,
    appInfo,
    vaultInfo,
    deleteVault,
    resetWorkspace,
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
        <VaultListSectionHeader
          sort={list.sort}
          onSortChange={list.onSortChange}
          viewMode={list.viewMode}
          onViewModeChange={list.onViewModeChange}
          search={list.search}
          onSearchChange={list.onSearchChange}
          onNewVault={list.onNewVault}
        />
        <VaultListDataFolderNotice />
        <VaultListNotices
          groupsUnavailable={list.groupsUnavailable}
          lettersLost={list.lettersLost}
        />
        <VaultList
          rows={list.displayRows}
          pipelineListStatus={list.pipelineListStatus}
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
          onOpenVaultInfo={list.onOpenVaultInfo}
          onOpenSettings={list.onOpenSettings}
          onOpenDelete={list.onOpenDelete}
          onOpenResetWorkspace={list.onOpenResetWorkspace}
          onOpenGroupSettings={list.onOpenGroupSettings}
          onOpenGroupDelete={list.onOpenGroupDelete}
          onToggleGroupCollapsed={list.onToggleGroupCollapsed}
          onExportVault={list.onExportVault}
          onOpenDataFolder={header.onOpenDataFolder}
          onOpenImportInto={list.onOpenImportInto}
          onOpenFileManager={screen.openFromVault}
          onLockVault={list.onLockVault}
          onUnlockVault={list.onUnlockVault}
          onCloseNow={list.onCloseNow}
          onStopWork={list.onStopWork}
          onDeleteWork={list.onDeleteWork}
          onStopBackupsFollow={list.onStopBackupsFollow}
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
        moveJob={backups.moveJob}
        onMove={backups.onMove}
        onStopMove={backups.onStopMove}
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
      <ResetWorkspaceModal
        vault={resetWorkspace.vault}
        pipelineListStatus={list.pipelineListStatus}
        onClose={resetWorkspace.onClose}
        onReset={resetWorkspace.onReset}
      />
      <DeleteNowModal {...list.deleteNow} />
      <ImportIntoVaultModal
        vault={importInto.vault}
        asideForQuestion={importInto.asideForQuestion}
        pipelineListStatus={list.pipelineListStatus}
        job={importInto.job}
        failure={importInto.failure}
        onClearFailure={importInto.onClearFailure}
        onClose={importInto.onClose}
        onImport={importInto.onImport}
        onStop={importInto.onStop}
      />
      <ExportVaultModal
        vault={exportVault.vault}
        open={exportVault.open}
        running={exportVault.running}
        failure={exportVault.failure}
        onClearFailure={exportVault.onClearFailure}
        folders={exportVault.folders}
        onClose={exportVault.onClose}
        onConfirm={exportVault.onConfirm}
        onStop={exportVault.onStop}
      />
      <VaultSettingsModal
        vault={settings.vault}
        area={settings.area}
        open={settings.open}
        onClose={settings.onClose}
        pipelineListStatus={list.pipelineListStatus}
        onVaultSettingsSaved={settings.onVaultSettingsSaved}
        onRenamed={settings.onRenamed}
        onPersistBusyChange={settings.onPersistBusyChange}
        onNotice={settings.onNotice}
        passwordJob={settings.passwordJob}
        passwordOutcome={settings.passwordOutcome}
        onChangePassword={settings.onChangePassword}
        onFinishPasswordChange={settings.onFinishPasswordChange}
        onStopPasswordChange={settings.onStopPasswordChange}
        kdfJob={settings.kdfJob}
        kdfOutcome={settings.kdfOutcome}
        onChangeKdf={settings.onChangeKdf}
        onStopKdfChange={settings.onStopKdfChange}
        storageJob={settings.storageJob}
        storageOutcome={settings.storageOutcome}
        onChangeStorage={settings.onChangeStorage}
        onStopStorageChange={settings.onStopStorageChange}
        groups={settings.groups}
        takenNames={settings.takenNames}
        onCommitGroupAssignment={settings.onCommitGroupAssignment}
      />
      <VaultGroupSettingsModal
        groupId={groupSettings.groupId}
        group={groupSettings.group}
        vaults={groupSettings.vaults}
        groups={groupSettings.groups}
        includeHidden={groupSettings.includeHidden}
        onClose={groupSettings.onClose}
        onSave={groupSettings.onSave}
        onNotice={groupSettings.onNotice}
        onBusyTimeout={groupSettings.onBusyTimeout}
      />
      <VaultGroupDeleteModal
        groupId={groupDelete.groupId}
        group={groupDelete.group}
        onClose={groupDelete.onClose}
        onDelete={groupDelete.onDelete}
        onNotice={groupDelete.onNotice}
        onBusyTimeout={groupDelete.onBusyTimeout}
      />
      <FileManagerLayer vaults={list.vaults} />
      <AppSettingsModal
        open={appSettings.open}
        onClose={appSettings.onClose}
        onDirtyChange={appSettings.onDirtyChange}
        onNotice={appSettings.onNotice}
        hasOpenVault={!appEditAllowed("unlocked_folders", list.vaults, list.pipelineListStatus)}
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
        onNotice={groupsModal.onNotice}
        onBusyTimeout={groupsModal.onBusyTimeout}
        onClose={groupsModal.onClose}
        onDirtyChange={groupsModal.onDirtyChange}
      />
      <DataFolderModal
        open={dataFolder.open}
        onClose={dataFolder.onClose}
        onDirtyChange={dataFolder.onDirtyChange}
        vaultActivityBlocksChange={
          !appEditAllowed("data_folder", list.vaults, list.pipelineListStatus)
        }
        canDeleteInUse={dataFolder.canDeleteInUse}
        exportControls={dataFolder.exportControls}
        onNotice={appSettings.onNotice}
      />
      <OverwriteModal state={screen.overwrite} />
      <LogsModal open={logs.open} onClose={logs.onClose} />
      <HelpModal open={help.open} onClose={help.onClose} />
      <AppInfoModal
        open={appInfo.open}
        onClose={appInfo.onClose}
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
        takenNames={createVault.takenNames}
        existingOrders={createVault.existingOrders}
        groups={createVault.groups}
        groupsUnavailable={createVault.groupsUnavailable}
        initialDraft={createVault.initialDraft}
        initialStep={createVault.initialStep}
        onClose={createVault.onClose}
        onCreate={createVault.onCreate}
      />
    </AppShell>
  );
}
