import { createContext, useContext, type ReactNode } from "react";
import type { AppServices, TooNewFile } from "@upriv/shared";
import { useTooNewFiles } from "@upriv/shared/react";

const ServicesContext = createContext<AppServices | null>(null);

interface ServicesProviderProps {
  services: AppServices;
  children: ReactNode;
}

export function ServicesProvider({ services, children }: ServicesProviderProps) {
  return <ServicesContext.Provider value={services}>{children}</ServicesContext.Provider>;
}

export function useServices(): AppServices {
  const ctx = useContext(ServicesContext);
  if (!ctx) {
    throw new Error("useServices must be used within ServicesProvider");
  }
  return ctx;
}

export function useDeviceService(): AppServices["device"] {
  return useServices().device;
}

export function useVaultService(): AppServices["vault"] {
  return useServices().vault;
}

export function useVaultGroupService(): AppServices["vaultGroups"] {
  return useServices().vaultGroups;
}

export function useAppSettingsService(): AppServices["appSettings"] {
  return useServices().appSettings;
}

export function useBackupService(): AppServices["backups"] {
  return useServices().backups;
}

export function useDataFolderExportService(): AppServices["dataFolderExport"] {
  return useServices().dataFolderExport;
}

export function useJobService(): AppServices["jobs"] {
  return useServices().jobs;
}

export function useLogService(): AppServices["logs"] {
  return useServices().logs;
}

export function useVaultFileSystemService(): AppServices["filesystem"] {
  return useServices().filesystem;
}

export function useVaultLifecycleService(): AppServices["lifecycle"] {
  return useServices().lifecycle;
}

export function useCreateVaultService(): AppServices["createVault"] {
  return useServices().createVault;
}

export function useVaultSecurityService(): AppServices["vaultSecurity"] {
  return useServices().vaultSecurity;
}

export function useOptionalVaultSecurityService(): AppServices["vaultSecurity"] | null {
  return useContext(ServicesContext)?.vaultSecurity ?? null;
}

export function useOptionalClipboardService(): AppServices["clipboard"] | null {
  return useContext(ServicesContext)?.clipboard ?? null;
}

export function useFolderListService(): AppServices["folderLists"] {
  return useServices().folderLists;
}

export function useDataFolderService(): AppServices["dataFolder"] {
  return useServices().dataFolder;
}

/** Core's set of files a newer Upriv wrote, as the latest answer carried it. */
export function useTooNew(): readonly TooNewFile[] {
  return useTooNewFiles(useServices().tooNew);
}
