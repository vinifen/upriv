import type { ReactNode } from "react";
import { StyleSheet, Text, View } from "react-native";
import { MODAL_CLOSE_MS } from "@upriv/shared";
import {
  DataFolderListingProvider,
  DataFolderNoticeProvider,
  useDataFolderGate,
  useFileNoticeToasts,
  useToast,
} from "@upriv/shared/react";
import { shownPath } from "@/components/folder-list";
import {
  Button,
  CoveredScreen,
  FloatingToast,
  Modal,
  ModalFooterActions,
  Toast,
} from "@/components/ui";
import { useAppSettingsContext } from "@/features/app/settings";
import { useTranslation } from "@/i18n";
import { mobileErrorI18nKey } from "@/lib/errorMessages";
import { msSinceLaunch } from "@/lib/nativeSplash";
import { useServices } from "@/platform/services";
import { useTheme } from "@/theme";
import { DataFolderSetupScreen } from "./DataFolderSetupScreen";
import { OpeningCover } from "./OpeningCover";

interface DataFolderGateProps {
  children: ReactNode;
}

/**
 * Opens the data folder in use under one cover with the icon, at launch and
 * after every switch, loss (a drive away, a grant gone), or delete
 * (`useDataFolderGate`), and blocks with the data folder list while none is.
 * It holds the notice of another data folder than last time, or of one that
 * is back, which the vault list shows, and the toast of what core did to a
 * file it could not read, from any answer that carries it (`fileNotices`).
 *
 * Children stay mounted under `pointerEvents="none"` while blocked.
 */
export function DataFolderGate({ children }: DataFolderGateProps) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  const { dataFolder, fileNotices } = useServices();
  const { settings, opening, reloadSettings, detachSettings, adoptDataFolder } =
    useAppSettingsContext();
  const news = useToast();
  const notices = useToast();
  useFileNoticeToasts(fileNotices, notices.show, t, shownPath);
  const gate = useDataFolderGate({
    service: dataFolder,
    opening,
    locale: settings.ui.locale,
    reloadSettings,
    detachSettings,
    adoptDataFolder,
    windowCloseMs: MODAL_CLOSE_MS,
    sinceLaunch: msSinceLaunch,
    errorText: (error, fallback) => t(mobileErrorI18nKey(error, fallback)),
    t,
    showToast: news.show,
  });
  // Above the Gate's own windows while one is up; over the app otherwise, so it never holds a touch.
  const GateToast = gate.setup !== null || gate.envFolder !== null ? FloatingToast : Toast;

  return (
    <View style={[styles.root, { backgroundColor: colors.background }]}>
      <CoveredScreen covered={gate.blocked} style={styles.children}>
        <DataFolderListingProvider value={gate.listing}>
          <DataFolderNoticeProvider value={gate.notice}>{children}</DataFolderNoticeProvider>
        </DataFolderListingProvider>
      </CoveredScreen>

      <DataFolderSetupScreen setup={gate.setup} onOpened={gate.onSetupOpened} />
      <OpeningCover {...gate.cover} />

      <Modal
        open={gate.envFolder !== null}
        title={t("modal.data_folder_setup.title")}
        titleIcon="folder"
        onClose={gate.dismissEnvFolder}
        panelClassName="max-w-lg"
        dismissible
        footer={
          <ModalFooterActions layout="confirm">
            <Button
              label={t("action.continue")}
              variant="primary"
              onPress={gate.dismissEnvFolder}
            />
          </ModalFooterActions>
        }
      >
        <Text style={typography.bodyMuted}>
          {t("modal.data_folder_setup.env_override", { path: gate.envFolder ?? "" })}
        </Text>
      </Modal>
      <GateToast toast={news.toast} onDismiss={news.dismiss} />
      <GateToast toast={notices.toast} onDismiss={notices.dismiss} />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  children: { flex: 1 },
});
