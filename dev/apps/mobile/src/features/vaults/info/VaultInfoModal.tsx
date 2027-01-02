import { useMemo } from "react";
import { StyleSheet, View } from "react-native";
import { shownPath } from "@/components/folder-list";
import { SettingsAccordionSection } from "@/components/settings";
import { InfoFieldList } from "@/features/app/info/InfoFieldList";
import { Button, ContentSkeleton, Modal } from "@/components/ui";
import { Text } from "@/components/ui/Text";
import { useAppSettingsContext } from "@/features/app/settings";
import { useTranslation } from "@/i18n";
import {
  buildVaultInfoSections,
  type VaultGroup,
  type VaultListItem,
  type VaultPipelineListStatus,
} from "@upriv/shared";
import {
  useDeviceRegistry,
  useVaultInfoData,
  useDataFolderIntegrityClose,
} from "@upriv/shared/react";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";
import {
  useBackupService,
  useFolderListService,
  useTooNew,
  useDataFolderService,
  useVaultSecurityService,
  useVaultService,
} from "@/platform/services";

interface VaultInfoModalProps {
  vault: VaultListItem | null;
  open: boolean;
  onClose: () => void;
  groups?: readonly VaultGroup[];
  pipelineListStatus?: VaultPipelineListStatus;
}

export function VaultInfoModal({
  vault,
  open,
  onClose,
  groups = [],
  pipelineListStatus = {},
}: VaultInfoModalProps) {
  const { t, dateFormat } = useTranslation();
  const { colors, typography } = useTheme();
  const { reportDataFolderIntegrityFailure } = useAppSettingsContext();
  const vaultService = useVaultService();
  const backupService = useBackupService();
  const dataFolderService = useDataFolderService();
  const folderListService = useFolderListService();
  const securityService = useVaultSecurityService();
  const { snapshot, loadError, loadFailure, retryLoad } = useVaultInfoData({
    vault,
    open,
    groups,
    dateFormat,
    vaultService,
    backupService,
    dataFolderService,
    folderListService,
    securityService,
    deviceRegistry: useDeviceRegistry(),
    tooNew: useTooNew(),
    fallbackDataFolderBase: "",
  });

  useDataFolderIntegrityClose(open, loadFailure, reportDataFolderIntegrityFailure, onClose);

  const sections = useMemo(() => {
    if (!snapshot) return [];
    return buildVaultInfoSections(snapshot, t, pipelineListStatus, shownPath);
  }, [pipelineListStatus, snapshot, t]);

  if (!open || !vault) return null;

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t("modal.vault_info.title")}
      titleIcon="info"
      contextTitle={vault.displayName}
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
