import type { AppServices } from "@upriv/shared";
import { useEffect, type ReactNode } from "react";
import { AppState } from "react-native";
import { DataFolderGate, MobileDataFolderDeleteProvider } from "@/features/app/data-folder";
import { AppSettingsProvider, SettingsPersistErrorToast } from "@/features/app/settings";
import { FileManagerProvider } from "@/features/vaults/file-manager";
import { DropdownOverlayProvider } from "@/components/ui/DropdownOverlayHost";
import { ThemeProvider } from "@/theme";
import { createServices, ServicesProvider, useClipboardService } from "@/platform/services";

interface AppProvidersProps {
  children: ReactNode;
}

let appServices: AppServices | null = null;

/** Made on the first render, so the error screen shows why when they cannot be, and kept by its Reload. */
function sharedServices(): AppServices {
  appServices ??= createServices();
  return appServices;
}

/** Delay before one post-resume recheck so Android 10+ window focus has settled. */
const ANDROID_FOCUS_RETRY_MS = 350;

/**
 * Re-checks expired sensitive clipboard marks when returning to the foreground.
 * On Android 10+, background apps cannot read the clipboard to verify a mark,
 * and `AppState` emits `"active"` before window focus is granted, so an
 * unmatched immediate check retries once after focus settles.
 */
function ClipboardExpiryWatcher() {
  const clipboard = useClipboardService();
  useEffect(() => {
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let active = AppState.currentState === "active";
    let gen = 0;
    const clearRetry = () => {
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
    };
    const sub = AppState.addEventListener("change", (next) => {
      gen += 1;
      const myGen = gen;
      active = next === "active";
      clearRetry();
      if (!active) return;
      void clipboard
        .checkExpired()
        .then((cleared) => {
          if (cleared || !active || myGen !== gen) return;
          clearRetry();
          retryTimer = setTimeout(() => {
            retryTimer = null;
            if (active && myGen === gen) void clipboard.checkExpired().catch(() => undefined);
          }, ANDROID_FOCUS_RETRY_MS);
        })
        .catch(() => undefined);
    });
    return () => {
      gen += 1;
      active = false;
      clearRetry();
      sub.remove();
    };
  }, [clipboard]);
  return null;
}

/**
 * Provider order (invariant — matches desktop + theme):
 * 1. ServicesProvider
 * 2. AppSettingsProvider (+ i18n)
 * 3. ThemeProvider (reads settings.ui.theme)
 * 4. DropdownOverlayProvider (anchored menus; same window as triggers)
 * 5. DataFolderGate + persist toast (must be under ThemeProvider)
 * 6. FileManagerProvider — under gate so session state survives the Gate's screens
 */
export function AppProviders({ children }: AppProvidersProps) {
  return (
    <ServicesProvider services={sharedServices()}>
      <ClipboardExpiryWatcher />
      <AppSettingsProvider>
        <ThemeProvider>
          <DropdownOverlayProvider>
            <MobileDataFolderDeleteProvider>
              <DataFolderGate>
                <FileManagerProvider>{children}</FileManagerProvider>
              </DataFolderGate>
            </MobileDataFolderDeleteProvider>
          </DropdownOverlayProvider>
          <SettingsPersistErrorToast />
        </ThemeProvider>
      </AppSettingsProvider>
    </ServicesProvider>
  );
}
