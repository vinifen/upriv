import { useCallback, useMemo } from "react";
import { VaultSettingsSection } from "@/components/settings";
import { Button, ContentSkeleton, Modal } from "@/components/ui";
import { useAppSettingsContext } from "@/features/app/settings";
import { useTranslation } from "@/i18n";
import { APP_VERSION, getAppVersion, getSessionAppVersion } from "@/lib";
import { useDeviceService, useTooNew, useDataFolderService } from "@/platform/services";
import { buildAppInfoSections, type VaultGroup, type VaultListItem } from "@upriv/shared";
import {
  useDeviceRegistry,
  useAppInfoData,
  useDataFolderIntegrityClose,
} from "@upriv/shared/react";
import { InfoFieldList } from "./InfoFieldList";

interface AppInfoModalProps {
  open: boolean;
  onClose: () => void;
  vaults: VaultListItem[];
  groups: VaultGroup[];
}

export function AppInfoModal({ open, onClose, vaults, groups }: AppInfoModalProps) {
  const { t } = useTranslation();
  const { settings, showHiddenVaultsSession, reportDataFolderIntegrityFailure } =
    useAppSettingsContext();
  const showHiddenVaults = settings.ui.always_show_hidden_vaults || showHiddenVaultsSession;
  const dataFolderService = useDataFolderService();
  const deviceService = useDeviceService();

  const getVersion = useCallback(async () => {
    const versionInfo = await getAppVersion();
    return {
      version: versionInfo.version || getSessionAppVersion()?.version || APP_VERSION,
      distribution: versionInfo.distribution ?? null,
      versionOffline: Boolean(versionInfo.offline),
    };
  }, []);

  const { snapshot, loadError, loadFailure, retryLoad } = useAppInfoData({
    open,
    vaults,
    groups,
    settings,
    dataFolderService,
    deviceService,
    deviceRegistry: useDeviceRegistry(),
    tooNew: useTooNew(),
    getVersion,
    showHiddenVaults,
  });

  useDataFolderIntegrityClose(open, loadFailure, reportDataFolderIntegrityFailure, onClose);

  const sections = useMemo(() => {
    if (!snapshot) return [];
    return buildAppInfoSections(snapshot, t);
  }, [snapshot, t]);

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t("modal.app_info.title")}
      titleIcon="info"
      panelClassName="max-w-3xl"
    >
      {snapshot ? (
        <div className="space-y-2">
          {loadError ? (
            <div className="flex flex-col gap-3">
              <p className="text-sm text-on-surface-variant">{t("modal.info.load_error")}</p>
              <Button variant="ghost" size="sm" onClick={retryLoad}>
                {t("modal.info.action.retry")}
              </Button>
            </div>
          ) : null}
          {sections.map((section) => (
            <VaultSettingsSection key={section.id} title={section.title} defaultOpen>
              <InfoFieldList fields={section.fields} />
            </VaultSettingsSection>
          ))}
        </div>
      ) : loadError ? (
        <div className="flex flex-col gap-3">
          <p className="text-sm text-on-surface-variant">{t("modal.info.load_error")}</p>
          <Button variant="ghost" size="sm" onClick={retryLoad}>
            {t("modal.info.action.retry")}
          </Button>
        </div>
      ) : (
        <ContentSkeleton label={t("modal.info.loading")} />
      )}
    </Modal>
  );
}
