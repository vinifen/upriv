import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { useFileManagerShell } from "@upriv/shared/react";

/** The screen a file manager opens over. While one covers it, a screen reader skips it. */
export function BehindFileManager({ children }: { children: ReactNode }) {
  const covered = useFileManagerShell().maximizedVaultId !== null;
  return (
    <View
      style={styles.root}
      accessibilityElementsHidden={covered}
      importantForAccessibility={covered ? "no-hide-descendants" : "auto"}
    >
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
});
