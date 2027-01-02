import { useCallback, useMemo } from "react";
import { StyleSheet, View } from "react-native";
import { SettingsAccordionSection } from "@/components/settings";
import { Button, ContentSkeleton, Modal } from "@/components/ui";
import { Text } from "@/components/ui/Text";
import { useAppSettingsContext } from "@/features/app/settings";
import { useTranslation } from "@/i18n";
import { getMobileAppVersion } from "@/lib/appVersion";
import { useDeviceService, useTooNew, useDataFolderService } from "@/platform/services";
import { buildAppInfoSections, type VaultGroup, type VaultListItem } from "@upriv/shared";
import {
  useDeviceRegistry,
  useAppInfoData,
  useDataFolderIntegrityClose,
} from "@upriv/shared/react";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";
import { InfoFieldList } from "./InfoFieldList";

interface AppInfoModalProps {
  open: boolean;
  onClose: () => void;
  vaults: VaultListItem[];
  groups: VaultGroup[];
}

export function AppInfoModal({ open, onClose, vaults, groups }: AppInfoModalProps) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  const { settings, showHiddenVaultsSession, reportDataFolderIntegrityFailure } =
    useAppSettingsContext();
  const showHiddenVaults = settings.ui.always_show_hidden_vaults || showHiddenVaultsSession;
  const dataFolderService = useDataFolderService();
  const deviceService = useDeviceService();

  const getVersion = useCallback(() => {
    const versionInfo = getMobileAppVersion();
    return {
      version: versionInfo.version,
      distribution: versionInfo.distribution,
      versionOffline: versionInfo.offline,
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
      size="page"
    >
      {snapshot ? (
        <View style={styles.sections}>
          {loadError ? (
            <View style={styles.errorWrap}>
              <Text style={[typography.bodyMuted, { color: colors.onSurfaceVariant }]}>
                {t("modal.info.load_error")}
              </Text>
              <Button
                variant="ghost"
                size="sm"
                label={t("modal.info.action.retry")}
                onPress={retryLoad}
              />
            </View>
          ) : null}
          {sections.map((section) => (
            <SettingsAccordionSection key={section.id} title={section.title} defaultOpen>
              <InfoFieldList fields={section.fields} />
            </SettingsAccordionSection>
          ))}
        </View>
      ) : loadError ? (
        <View style={styles.errorWrap}>
          <Text style={[typography.bodyMuted, { color: colors.onSurfaceVariant }]}>
            {t("modal.info.load_error")}
          </Text>
          <Button
            variant="ghost"
            size="sm"
            label={t("modal.info.action.retry")}
            onPress={retryLoad}
          />
        </View>
      ) : (
        <ContentSkeleton label={t("modal.info.loading")} />
      )}
    </Modal>
  );
}

const styles = StyleSheet.create({
  sections: {
    gap: spacing.sm,
  },
  errorWrap: {
    gap: spacing.md,
  },
});
