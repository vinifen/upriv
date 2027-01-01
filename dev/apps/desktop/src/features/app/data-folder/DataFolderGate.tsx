import { useLayoutEffect, useRef, type ReactNode } from "react";
import { Button, Modal, Toast } from "@/components/ui";
import {
  DataFolderListingProvider,
  DataFolderNoticeProvider,
  useDataFolderGate,
  useToast,
} from "@upriv/shared/react";
import { useTranslation } from "@/i18n";
import { desktopErrorI18nKey } from "@/lib/errorMessages";
import { useDaemonReady } from "@/lib/useDaemonReady";
import { useAppSettingsContext } from "@/features/app/settings";
import { useDataFolderService } from "@/platform/services";
import { DataFolderSetupModal } from "./DataFolderSetupModal";
import { OpeningCover } from "./OpeningCover";

interface DataFolderGateProps {
  children: ReactNode;
}

/**
 * Opens the data folder in use under one cover with the icon, at launch and
 * after every switch, loss, or delete (`useDataFolderGate`), and blocks with
 * the data folder list while none is. It holds the notice of another data
 * folder than last time, or of one that is back, which the vault list shows.
 *
 * `UPRIV_DATA_FOLDER` stays in Rust: resolve takes no path from here.
 *
 * Children stay mounted, and `inert` while blocked, so providers keep state.
 * The cover also shows while the daemon is not there.
 */
export function DataFolderGate({ children }: DataFolderGateProps) {
  const { t } = useTranslation();
  const service = useDataFolderService();
  const { settings, opening, reloadSettings, detachSettings, adoptDataFolder } =
    useAppSettingsContext();
  const { toast, show: showToast, dismiss: dismissToast } = useToast();
  const gate = useDataFolderGate({
    service,
    opening,
    locale: settings.ui.locale,
    reloadSettings,
    detachSettings,
    adoptDataFolder,
    coreReady: useDaemonReady(),
    sinceLaunch: () => performance.now(),
    errorText: (error, fallback) => t(desktopErrorI18nKey(error, fallback)),
    t,
    showToast,
  });
  const { blocked } = gate;
  const childrenWrapRef = useRef<HTMLDivElement>(null);

  // `aria-hidden` does not take the list out of tab order. Without `inert`,
  // Electron focuses the first header button (⋮) on launch.
  useLayoutEffect(() => {
    const wrap = childrenWrapRef.current;
    if (wrap) wrap.inert = blocked;
    if (blocked || !wrap) return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && wrap.contains(active)) active.blur();
  }, [blocked]);

  return (
    <>
      <div
        ref={childrenWrapRef}
        aria-hidden={blocked || undefined}
        className={blocked ? "pointer-events-none select-none" : undefined}
      >
        <DataFolderListingProvider value={gate.listing}>
          <DataFolderNoticeProvider value={gate.notice}>{children}</DataFolderNoticeProvider>
        </DataFolderListingProvider>
      </div>
      <DataFolderSetupModal setup={gate.setup} onOpened={gate.onSetupOpened} />
      <OpeningCover {...gate.cover} />
      {gate.envFolder !== null ? (
        <Modal
          open
          title={t("modal.data_folder_setup.title")}
          titleIcon="folder"
          onClose={gate.dismissEnvFolder}
          dismissible
          panelClassName="max-w-lg"
          rootClassName="z-[200]"
          footer={
            <div className="flex justify-end">
              <Button variant="primary" size="md" onClick={gate.dismissEnvFolder}>
                {t("action.continue")}
              </Button>
            </div>
          }
        >
          <p className="text-sm leading-relaxed text-on-surface-variant" role="status">
            {t("modal.data_folder_setup.env_override", { path: gate.envFolder })}
          </p>
        </Modal>
      ) : null}
      <Toast toast={toast} onDismiss={dismissToast} className="z-[230]" />
    </>
  );
}
