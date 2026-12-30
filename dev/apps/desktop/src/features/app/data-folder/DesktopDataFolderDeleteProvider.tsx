import { useCallback, useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import {
  formatDataFolderDeletedToast,
  formatDataFolderDeleteError,
  type DataFolderDeleteOutcome,
} from "@upriv/shared";
import { DataFolderDeleteProvider, useDataFolderDelete, useToast } from "@upriv/shared/react";
import { Toast } from "@/components/ui";
import { useTranslation } from "@/i18n";
import { desktopErrorI18nKey } from "@/lib/errorMessages";
import { publishDataFolderDeleteWork } from "@/lib/runningWork";
import { useDataFolderService, useJobService } from "@/platform/services";
import { useAppSettingsContext } from "@/features/app/settings";
import { DataFolderDeletingScreen } from "./DataFolderDeletingScreen";

function DesktopDataFolderDeleteShell({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const { running, waiting, failure } = useDataFolderDelete();
  const wrapRef = useRef<HTMLDivElement>(null);
  const inUseWaiting = waiting.some((item) => item.target.inUse);
  const blocking = Boolean(running?.target.inUse || inUseWaiting || failure !== null);

  useEffect(() => {
    const active = running ?? waiting[0] ?? null;
    if (!active) {
      publishDataFolderDeleteWork(null);
      return;
    }
    publishDataFolderDeleteWork({
      key: `data_folder_delete:${active.id}`,
      label: t("modal.data_folder_delete.title"),
      startedAt: running ? running.startedAt : null,
      stoppingSince: null,
      stoppable: false,
      stop: () => {},
    });
    return () => publishDataFolderDeleteWork(null);
  }, [running, t, waiting]);

  useLayoutEffect(() => {
    const wrap = wrapRef.current;
    if (wrap) wrap.inert = blocking;
    if (!blocking || !wrap) return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && wrap.contains(active)) active.blur();
  }, [blocking]);

  return (
    <>
      <div
        ref={wrapRef}
        aria-hidden={blocking || undefined}
        className={blocking ? "pointer-events-none select-none" : undefined}
      >
        {children}
      </div>
      <DataFolderDeletingScreen />
    </>
  );
}

/**
 * Mounts the shared `DataFolderDeleteProvider` between `AppSettingsProvider`
 * and `DataFolderGate`, connects it to Electron quit work reporting, toasts,
 * and the non-dismissible in-use deleting screen.
 */
export function DesktopDataFolderDeleteProvider({ children }: { children: ReactNode }) {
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
      formatDataFolderDeleteError(error, t) ?? t(desktopErrorI18nKey(error, "error.unexpected")),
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
      <DesktopDataFolderDeleteShell>{children}</DesktopDataFolderDeleteShell>
      <Toast toast={toast} onDismiss={dismissToast} className="z-[230]" />
    </DataFolderDeleteProvider>
  );
}
