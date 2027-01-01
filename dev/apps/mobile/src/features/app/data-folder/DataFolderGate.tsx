import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, StyleSheet, Text, View } from "react-native";
import {
  sessionsEndedMessage,
  unchangedNameNotices,
  type DataFolderSwitch,
  type UnchangedName,
} from "@upriv/shared";
import { shownPath } from "@/components/folder-list";
import { useServices } from "@/platform/services";
import { useAppSettingsContext } from "@/features/app/settings";
import { useTranslation } from "@/i18n";
import { mobileErrorI18nKey } from "@/lib/errorMessages";
import {
  DataFolderNoticeProvider,
  useDataFolderNotices,
  useFileNoticeToasts,
  useOperationLimit,
  useToast,
} from "@upriv/shared/react";
import {
  Button,
  CoveredScreen,
  FloatingToast,
  Modal,
  ModalFooterActions,
  Toast,
} from "@/components/ui";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";
import { DataFolderSetupScreen, type SetupScreen } from "./DataFolderSetupScreen";
import { AppBootCover } from "./AppBootCover";

interface DataFolderGateProps {
  children: ReactNode;
}

/**
 * Resolves the data folder on launch and blocks with the data folder list
 * until one is in use (RN parity for desktop `DataFolderGate`): the first
 * run, or a choice that did not answer (with the search for one that does).
 * A data folder lost while Upriv runs (a drive away, a grant gone) stays the
 * one to open, so the resolve after it lands on the same screens. It holds
 * the notice of another data folder than last time, or of one that is back,
 * which the vault list shows.
 *
 * - `found` (with env override notice when `source === "explicit"`)
 * - Loading / applying limits with retry
 * - Launch cover (`AppBootCover`) until settings and the first resolve settle
 * - Epoch soft-block while re-resolve runs after a mutation
 * - The toast of what core did to a file it could not read, from any answer
 *   that carries it (`fileNotices`)
 *
 * Children stay mounted under `pointerEvents="none"` while blocked.
 */
export function DataFolderGate({ children }: DataFolderGateProps) {
  const { t } = useTranslation();
  const tRef = useRef(t);
  tRef.current = t;
  const { colors, typography } = useTheme();
  const { dataFolder, fileNotices } = useServices();
  const {
    settings,
    settingsReady,
    settingsLoadFailed,
    dataFolderEpoch,
    reloadSettings,
    adoptDataFolder,
  } = useAppSettingsContext();
  /** Seeds `app_settings.toml` when a resolve writes it new; read when the resolve starts. */
  const localeRef = useRef(settings.ui.locale);
  localeRef.current = settings.ui.locale;
  const { toast, show: showToast, dismiss: dismissToast } = useToast();
  const { view, onResolved, onSearched } = useDataFolderNotices({
    service: dataFolder,
    locale: settings.ui.locale,
    onOpened: adoptDataFolder,
    onOpenFailed: (error) =>
      showToast(t(mobileErrorI18nKey(error, "modal.data_folder_setup.error_init"))),
  });
  const notices = useToast();
  useFileNoticeToasts(fileNotices, notices.show, t, shownPath);
  const [ready, setReady] = useState(false);
  /** Starts true so the launch resolve runs under `OPERATION_LIMIT_MS`. */
  const [applying, setApplying] = useState(true);
  /** Latched once the launch settles; `AppBootCover` covers everything until then. */
  const [booted, setBooted] = useState(false);
  const [screen, setScreen] = useState<SetupScreen | null>(null);
  /** The vaults that ended with a lost data folder, as the blocking resolve named them. */
  const [ended, setEnded] = useState<readonly string[]>([]);
  const [resolveError, setResolveError] = useState<string | null>(null);
  /** Non-blocking notice when env/CLI sets an explicit data folder override. */
  const [envOverridePath, setEnvOverridePath] = useState<string | null>(null);
  const [settingsLoadTimedOut, setSettingsLoadTimedOut] = useState(false);
  const resolveGen = useRef(0);
  const readyRef = useRef(ready);
  readyRef.current = ready;
  const prevEpochRef = useRef(dataFolderEpoch);

  const block = useCallback(
    (next: SetupScreen | null, error: string | null, lost: readonly string[] = []) => {
      setScreen(next);
      setEnded(lost);
      setResolveError(error);
      setApplying(false);
      setReady(false);
    },
    [],
  );

  const runResolve = useCallback((): Promise<void> => {
    if (!settingsReady) return Promise.resolve();
    const gen = ++resolveGen.current;
    return (async () => {
      try {
        const result = await dataFolder.resolve({ initialSettings: { locale: localeRef.current } });
        if (gen !== resolveGen.current) return;
        onResolved(result);
        switch (result.status) {
          case "found":
            // The settings loaded before core activated this folder: read them
            // again, with its reconciled registry, before any device editor shows.
            await reloadSettings();
            if (gen !== resolveGen.current) return;
            setScreen(null);
            setResolveError(null);
            setApplying(false);
            setReady(true);
            setEnvOverridePath(result.source === "explicit" ? result.rootPath : null);
            return;
          case "needs_setup":
            block({ kind: "first_run" }, null, result.ended);
            return;
          case "choice_failed":
            block(
              { kind: "choice_failed", choice: result.choice, reason: result.reason },
              null,
              result.ended,
            );
            return;
        }
      } catch (error) {
        if (gen !== resolveGen.current) return;
        block(null, tRef.current(mobileErrorI18nKey(error, "error.service_unavailable")));
      }
    })();
  }, [block, onResolved, settingsReady, dataFolder, reloadSettings]);

  const runResolveRef = useRef(runResolve);
  runResolveRef.current = runResolve;

  useEffect(() => {
    if (dataFolderEpoch !== prevEpochRef.current) {
      prevEpochRef.current = dataFolderEpoch;
      // Soft-block children on the previous root while re-resolve runs after a mutation.
      if (readyRef.current) {
        setApplying(true);
        setReady(false);
      }
    }
    if (!settingsReady) return;
    void runResolveRef.current();
  }, [settingsReady, dataFolderEpoch]);

  const configured = useCallback(
    (
      change: DataFolderSwitch | null,
      ended: readonly string[],
      unchangedNames: readonly UnchangedName[] = [],
    ) => {
      setScreen(null);
      setResolveError(null);
      setApplying(true);
      setReady(false);
      onSearched(change);
      const names = unchangedNameNotices(unchangedNames, tRef.current);
      const message = [sessionsEndedMessage(ended, tRef.current), ...names]
        .filter(Boolean)
        .join(" ");
      if (message) showToast(message, names.length > 0 ? 8000 : undefined);
      void runResolveRef.current();
    },
    [onSearched, showToast],
  );

  const blocking = !ready || !settingsReady || applying;
  const showLoadingSettings = !settingsReady && screen === null && resolveError === null;
  const showApplying = applying && settingsReady && screen === null && resolveError === null;

  const settingsLimit = useOperationLimit(
    showLoadingSettings && !settingsLoadTimedOut && !settingsLoadFailed,
  );
  const applyingLimit = useOperationLimit(showApplying);

  useEffect(() => {
    if (!settingsLimit.timedOut || !showLoadingSettings) return;
    setSettingsLoadTimedOut(true);
  }, [settingsLimit.timedOut, showLoadingSettings]);

  useEffect(() => {
    if (settingsReady) setSettingsLoadTimedOut(false);
  }, [settingsReady]);

  useEffect(() => {
    if (!applyingLimit.timedOut || !showApplying) return;
    resolveGen.current += 1;
    setApplying(false);
    setReady(false);
    setResolveError(tRef.current("modal.data_folder_setup.error_timeout"));
  }, [applyingLimit.timedOut, showApplying]);

  const bootSettled =
    settingsReady && !applying && (ready || screen !== null || resolveError !== null);

  useEffect(() => {
    if (bootSettled) setBooted(true);
  }, [bootSettled]);

  const retrySettingsLoad = () => {
    setSettingsLoadTimedOut(false);
    void reloadSettings().catch(() => {
      // Context sets settingsLoadFailed; Gate stays on Retry until a successful load.
    });
  };

  const settingsLoadStuck = settingsLoadTimedOut || settingsLoadFailed;
  const settingsLoadVisible = showLoadingSettings && (settingsLimit.visible || settingsLoadStuck);
  const applyingVisible = showApplying && applyingLimit.visible;

  const settingsLoadStatus = (
    <GateLoadingStatus
      message={
        settingsLoadTimedOut
          ? t("loading.timed_out")
          : settingsLoadFailed
            ? t("error.service_unavailable")
            : t("modal.data_folder_setup.loading_settings")
      }
      onRetry={settingsLoadStuck ? retrySettingsLoad : undefined}
    />
  );

  const applyingStatus = <GateLoadingStatus message={t("modal.data_folder_setup.busy")} />;

  const overlayStyle = [styles.overlay, { backgroundColor: colors.modalScrim }];

  return (
    <View style={[styles.root, { backgroundColor: colors.background }]}>
      <CoveredScreen covered={blocking} style={styles.children}>
        <DataFolderNoticeProvider value={view}>{children}</DataFolderNoticeProvider>
      </CoveredScreen>

      <DataFolderSetupScreen
        open={settingsReady && screen !== null && resolveError === null}
        screen={screen}
        ended={ended}
        onConfigured={configured}
      />

      {booted && settingsLoadVisible ? (
        <View style={overlayStyle} accessibilityRole="progressbar">
          {settingsLoadStatus}
        </View>
      ) : null}

      {booted && applyingVisible ? (
        <View style={overlayStyle} accessibilityRole="progressbar">
          {applyingStatus}
        </View>
      ) : null}

      <AppBootCover
        done={booted}
        status={
          booted
            ? null
            : settingsLoadVisible
              ? settingsLoadStatus
              : applyingVisible
                ? applyingStatus
                : null
        }
      />

      <Modal
        open={Boolean(envOverridePath && ready && settingsReady)}
        title={t("modal.data_folder_setup.title")}
        titleIcon="folder"
        onClose={() => setEnvOverridePath(null)}
        panelClassName="max-w-lg"
        dismissible
        footer={
          <ModalFooterActions layout="confirm">
            <Button
              label={t("action.continue")}
              variant="primary"
              onPress={() => setEnvOverridePath(null)}
            />
          </ModalFooterActions>
        }
      >
        <Text style={typography.bodyMuted}>
          {t("modal.data_folder_setup.env_override", { path: envOverridePath ?? "" })}
        </Text>
      </Modal>

      <Modal
        open={resolveError !== null}
        title={t("modal.data_folder_setup.title")}
        titleIcon="folder"
        onClose={() => undefined}
        panelClassName="max-w-lg"
        dismissible={false}
        footer={
          <ModalFooterActions layout="confirm">
            <Button
              label={t("action.retry")}
              variant="primary"
              onPress={() => {
                setResolveError(null);
                setApplying(true);
                void runResolveRef.current();
              }}
            />
          </ModalFooterActions>
        }
      >
        <Text
          style={[typography.body, { color: colors.onErrorContainer }]}
          accessibilityRole="alert"
        >
          {resolveError ?? ""}
        </Text>
      </Modal>
      <FloatingToast toast={toast} onDismiss={dismissToast} />
      {/* What core did to a file it could not read: above the Gate's windows
          while one is up, over the app otherwise, so it never holds a touch. */}
      {screen !== null || resolveError !== null ? (
        <FloatingToast toast={notices.toast} onDismiss={notices.dismiss} />
      ) : (
        <Toast toast={notices.toast} onDismiss={notices.dismiss} />
      )}
    </View>
  );
}

interface GateLoadingStatusProps {
  message: string;
  onRetry?: () => void;
}

/** Spinner, or Retry once stuck. Reads the theme where it renders (cover vs overlay). */
function GateLoadingStatus({ message, onRetry }: GateLoadingStatusProps) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  return (
    <>
      {onRetry ? null : <ActivityIndicator size="large" color={colors.accent} />}
      <Text style={[typography.bodyMuted, styles.overlayText]}>{message}</Text>
      {onRetry ? <Button label={t("action.retry")} variant="primary" onPress={onRetry} /> : null}
    </>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  children: { flex: 1 },
  overlay: {
    ...StyleSheet.absoluteFillObject,
    alignItems: "center",
    justifyContent: "center",
    padding: spacing.xl,
    gap: spacing.md,
    zIndex: 100,
  },
  overlayText: { textAlign: "center" },
});
