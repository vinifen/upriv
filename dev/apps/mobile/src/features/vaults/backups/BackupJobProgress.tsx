import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import type { JobProgress, JobProgressCopy } from "@upriv/shared";
import { JobProgressBar, ModalFooterActions } from "@/components/ui";
import { Text } from "@/components/ui/Text";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";

interface BackupJobProgressProps {
  /** Names the backups when it covers several, or what runs. */
  title?: string;
  /** Names the bar for assistive technology. */
  label: string;
  /** `null` until core first answers `job_status`. */
  progress: JobProgress | null;
  /** When core started it; `null` while it waits its turn (Queued…). */
  startedAt: number | null;
  copy: JobProgressCopy;
  /** Its one action: an export's Stop, a delete's Delete now or Cancel. */
  action?: ReactNode;
  /** A line under the bar. */
  note?: string;
}

/**
 * A job that works on this vault's backups, an export or a delete: how far
 * it got, how long it has run (or that it waits its turn), and its action.
 */
export function BackupJobProgress({
  title,
  label,
  progress,
  startedAt,
  copy,
  action,
  note,
}: BackupJobProgressProps) {
  const { typography } = useTheme();

  return (
    <View style={styles.panel}>
      {title ? <Text style={[typography.body, styles.title]}>{title}</Text> : null}
      <JobProgressBar progress={progress} startedAt={startedAt} label={label} copy={copy} />
      {note ? <Text style={typography.caption}>{note}</Text> : null}
      {action ? <ModalFooterActions layout="dialog">{action}</ModalFooterActions> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  panel: { gap: spacing.sm },
  title: { fontWeight: "500" },
});
