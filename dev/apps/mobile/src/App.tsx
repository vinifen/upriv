import { useState } from "react";
import { StatusBar } from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { AppErrorBoundary } from "@/components/system/AppErrorBoundary";
import { AppProviders } from "@/providers/AppProviders";
import { VaultListScreen } from "@/features/vaults/list/VaultListScreen";
import { useTheme } from "@/theme";

/** The app's one screen, under the system's status bar. Everything else is a window over it. */
function ThemedScreen() {
  const { statusBarStyle } = useTheme();
  return (
    <>
      <StatusBar translucent backgroundColor="transparent" barStyle={statusBarStyle} />
      <VaultListScreen />
    </>
  );
}

export default function App() {
  const [resetKey, setResetKey] = useState(0);
  return (
    <AppErrorBoundary key={resetKey} onReload={() => setResetKey((n) => n + 1)}>
      <SafeAreaProvider>
        <AppProviders>
          <ThemedScreen />
        </AppProviders>
      </SafeAreaProvider>
    </AppErrorBoundary>
  );
}
