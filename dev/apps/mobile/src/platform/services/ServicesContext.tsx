import { createContext, useContext, type ReactNode } from "react";
import type { AppServices, TooNewFile } from "@upriv/shared";
import { useTooNewFiles } from "@upriv/shared/react";

const ServicesContext = createContext<AppServices | null>(null);

export function ServicesProvider({
  services,
  children,
}: {
  services: AppServices;
  children: ReactNode;
}) {
  return <ServicesContext.Provider value={services}>{children}</ServicesContext.Provider>;
}

export function useServices(): AppServices {
  const ctx = useContext(ServicesContext);
  if (!ctx) throw new Error("useServices must be used within ServicesProvider");
  return ctx;
}

export function useDeviceService() {
  return useServices().device;
}
export function useVaultService() {
  return useServices().vault;
}
export function useVaultGroupService() {
  return useServices().vaultGroups;
}
export function useAppSettingsService() {
  return useServices().appSettings;
}
export function useBackupService() {
  return useServices().backups;
}
/** Export data folder. Undefined where the build cannot write the zip (Expo Go mocks). */
export function useDataFolderExportService() {
  return useServices().dataFolderExport;
}
/**
 * Grants behind folders picked for an export or an import into a vault.
 * Undefined outside the Android native build.
 */
export function usePickedFolderGrants() {
  return useServices().pickedFolderGrants;
}
export function useJobService() {
  return useServices().jobs;
}
export function useLogService() {
  return useServices().logs;
}
export function useVaultFileSystemService() {
  return useServices().filesystem;
}
export function useVaultLifecycleService() {
  return useServices().lifecycle;
}
export function useCreateVaultService() {
  return useServices().createVault;
}
export function useDataFolderService() {
  return useServices().dataFolder;
}
export function useFolderListService() {
  return useServices().folderLists;
}
export function useVaultSecurityService() {
  return useServices().vaultSecurity;
}
export function useOptionalVaultSecurityService() {
  return useContext(ServicesContext)?.vaultSecurity ?? null;
}
export function useClipboardService() {
  return useServices().clipboard;
}
export function useOptionalClipboardService() {
  return useContext(ServicesContext)?.clipboard ?? null;
}
/** Core's set of files a newer Upriv wrote, as the latest answer carried it. */
export function useTooNew(): readonly TooNewFile[] {
  return useTooNewFiles(useServices().tooNew);
}
