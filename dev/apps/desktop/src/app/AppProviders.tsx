import type { ReactNode } from "react";
import { DataFolderGate, DesktopDataFolderDeleteProvider } from "@/features/app/data-folder";
import { AppSettingsProvider } from "@/features/app/settings";
import { FileManagerProvider } from "@/features/vaults/file-manager";
import { createServices, ServicesProvider } from "@/platform/services";
import { FileNoticeToasts } from "./FileNoticeToasts";
import { QuitClosingOverlay } from "./QuitClosingOverlay";

interface AppProvidersProps {
  children: ReactNode;
}

const appServices = createServices();

/**
 * Provider order (invariant):
 * 1. `ServicesProvider` — daemon RPC adapters
 * 2. `AppSettingsProvider` — settings + i18n (Gate needs settings)
 * 3. `DataFolderGate` — overlay until data folder ready; children stay mounted
 *    (`inert` + `pointer-events-none` + `aria-hidden` while blocked).
 *    (`ready` kept across re-resolve until a blocking state is confirmed)
 * 4. `FileManagerProvider` — under gate so session state survives the Gate's screens
 *
 * `FileNoticeToasts` sits beside the Gate, so a notice shows over any screen.
 */
export function AppProviders({ children }: AppProvidersProps) {
  return (
    <ServicesProvider services={appServices}>
      <AppSettingsProvider>
        <DesktopDataFolderDeleteProvider>
          <DataFolderGate>
            <FileManagerProvider>{children}</FileManagerProvider>
          </DataFolderGate>
        </DesktopDataFolderDeleteProvider>
        <FileNoticeToasts />
        <QuitClosingOverlay />
      </AppSettingsProvider>
    </ServicesProvider>
  );
}
