import { useCallback, type ReactNode } from "react";
import {
  formatDataFolderDeletedToast,
  formatDataFolderDeleteError,
  type DataFolderDeleteOutcome,
} from "@upriv/shared";
import { DataFolderDeleteProvider, useDataFolderDelete, useToast } from "@upriv/shared/react";
import { FloatingToast } from "@/components/ui";
import { useKeepAwakeWhile } from "@/hooks/useKeepAwakeWhile";
import { useTranslation } from "@/i18n";
import { mobileErrorI18nKey } from "@/lib/errorMessages";
import { useDataFolderService, useJobService } from "@/platform/services";
import { useAppSettingsContext } from "./AppSettingsContext";
import { DataFolderDeletingScreen } from "./DataFolderDeletingScreen";

function MobileDataFolderDeleteEffects() {
  const { running } = useDataFolderDelete();
  useKeepAwakeWhile(running !== null, "upriv-data-folder-delete");
  return <DataFolderDeletingScreen />;
}

/**
 * Mounts the shared `DataFolderDeleteProvider` inside `DropdownOverlayProvider`
 * around `DataFolderGate`, keeping the screen awake during deletes and
 * rendering the full-screen overlay and completion/error toasts.
 */
export function MobileDataFolderDeleteProvider({ children }: { children: ReactNode }) {
  const dataFolderService = useDataFolderService();
  const jobs = useJobService();
  const { holdIntegrityReports, leaveDeletedDataFolder } = useAppSettingsContext();
  const { t } = useTranslation();
  const { toast, show: showToast, dismiss: dismissToast } = useToast();

  const formatOutcomeToast = useCallback(
    (outcome: DataFolderDeleteOutcome) => formatDataFolderDeletedToast(outcome, t),
    [t],
  );
  const formatErrorToast = useCallback(
    (error: unknown) =>
      formatDataFolderDeleteError(error, t) ?? t(mobileErrorI18nKey(error, "error.unexpected")),
    [t],
  );

  return (
    <DataFolderDeleteProvider
      dataFolderService={dataFolderService}
      jobs={jobs}
      holdIntegrityReports={holdIntegrityReports}
      leaveDeletedDataFolder={leaveDeletedDataFolder}
      onToast={showToast}
      formatOutcomeToast={formatOutcomeToast}
      formatErrorToast={formatErrorToast}
    >
      {children}
      <MobileDataFolderDeleteEffects />
      <FloatingToast toast={toast} onDismiss={dismissToast} />
    </DataFolderDeleteProvider>
  );
}
