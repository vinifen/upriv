import { useCallback, useEffect, useState } from "react";
import { exportFolderIssue } from "../domain";

/** What a panel of the Backups window does with its backups. */
export type BackupPanelKind = "move" | "export" | "rename" | "delete";

/** The one panel open in the Backups window. */
export interface BackupPanel {
  kind: BackupPanelKind;
  keys: readonly string[];
  /** It acts on the selection, which stays as it is meanwhile. */
  batch: boolean;
}

/** What an export needs from a platform's folder field. */
export interface BackupExportFolder {
  path: string;
  picking: boolean;
  /** A pick still open is let go when it answers. */
  cancelPick: () => void;
}

export interface UseBackupPanelOptions {
  /** The Backups window is up. */
  open: boolean;
  /** Keys of the backups listed now: a panel about one that left the list closes. */
  listed: readonly string[];
  /** Some folder can take one of these backups. */
  canMove: (keys: readonly string[]) => boolean;
  exportFolder: BackupExportFolder;
  /** A backup export is running, of any vault. */
  exporting: boolean;
  onExportBusy: () => void;
  /** Export these backups into `destDir`. */
  onExport: (keys: readonly string[], destDir: string) => void;
}

function sameKeys(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((key) => b.includes(key));
}

/**
 * Move, Export copy, Rename, and Delete of the Backups window share one panel:
 * opening one closes the other, and asking for the open one again closes it.
 * It also closes once it cannot go on: a backup of it left the list, no folder
 * can take one any more, or another export started.
 */
export function useBackupPanel({
  open,
  listed,
  canMove,
  exportFolder: { path, picking, cancelPick },
  exporting,
  onExportBusy,
  onExport,
}: UseBackupPanelOptions) {
  const [asked, setAsked] = useState<BackupPanel | null>(null);
  const stands =
    asked !== null &&
    open &&
    asked.keys.every((key) => listed.includes(key)) &&
    !(asked.kind === "export" && exporting) &&
    !(asked.kind === "move" && !canMove(asked.keys));
  const panel = stands ? asked : null;

  useEffect(() => {
    if (!stands) setAsked(null);
  }, [stands]);

  const isExport = panel?.kind === "export";
  useEffect(() => (isExport ? cancelPick : undefined), [cancelPick, isExport]);

  /** Open the panel `kind` of these backups, or close it when it is the open one. */
  const toggle = useCallback(
    (kind: BackupPanelKind, keys: readonly string[], batch = false) => {
      if (keys.length === 0) return;
      if (kind === "export" && exporting) {
        onExportBusy();
        return;
      }
      setAsked((current) =>
        current?.kind === kind && sameKeys(current.keys, keys) ? null : { kind, keys, batch },
      );
    },
    [exporting, onExportBusy],
  );

  /** Close `which`, and no other that took its place meanwhile. */
  const close = useCallback((which: BackupPanel) => {
    setAsked((current) => (current === which ? null : current));
  }, []);

  /** Export into the folder in the field. Waits while it is missing or a pick is open. */
  const confirmExport = useCallback(() => {
    if (panel?.kind !== "export" || picking || exportFolderIssue(path) !== null) return;
    close(panel);
    onExport(panel.keys, path.trim());
  }, [close, onExport, panel, path, picking]);

  return { panel, toggle, close, confirmExport };
}
