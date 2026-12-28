import type { ReactNode } from "react";
import { StyleSheet } from "react-native";
import { useFileManagerShell } from "@upriv/shared/react";
import { CoveredScreen } from "@/components/ui";

/** The screen a file manager opens over. */
export function BehindFileManager({ children }: { children: ReactNode }) {
  const covered = useFileManagerShell().maximizedVaultId !== null;
  return (
    <CoveredScreen covered={covered} style={styles.root}>
      {children}
    </CoveredScreen>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
});
