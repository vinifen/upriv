import { useVaultSearch } from "@upriv/shared/react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useAppSettingsService, useServices } from "@/platform/services";
import { I18nProvider, useTranslation } from "@/i18n";
import { applyDocumentTheme } from "@/theme";
import {
  DEFAULT_PASSWORD_SETTINGS,
  LAUNCH_OPENING,
  NO_LISTS_SAVED,
  createDefaultAppSettings,
  holdsTooNew,
  isEmptyAppListChanges,
  normalizeAppSettings,
  RpcError,
  isDataFolderGoneError,
  shouldBumpDataFolderEpoch,
  dataFolderGoneRpcError,
} from "@upriv/shared";
import type {
  AppListChanges,
  AppSettings,
  AppSettingsPatch,
  DataFolderNews,
  DataFolderOpening,
  ListsSaved,
  DeviceRegistry,
  PasswordSettings,
} from "@upriv/shared";
import { ConfirmStopContext, DeviceNamesProvider, useToast } from "@upriv/shared/react";
import { desktopErrorI18nKey } from "@/lib/errorMessages";
import { Toast } from "@/components/ui";
import type { I18nKey } from "@/i18n";

interface PersistOptions {
  /** What changed in the app's folder lists: core applies it to the file as it is now. */
  lists?: AppListChanges;
  /**
   * Apply the patch in RAM only. Used when core already wrote the same field
   * (`vault_rename` patches `[ui].last_opened_vault`).
   */
  memoryOnly?: boolean;
}

interface AppSettingsContextValue {
  settings: AppSettings;
  /**
   * True when a data folder is in use (its app_settings.toml, or the defaults
   * standing in for one a newer Upriv wrote), not the defaults of a run with none.
   */
  settingsOnDisk: boolean;
  /**
   * The opening of the data folder in use. `DataFolderGate` runs each new one:
   * the launch, a switch, and a data folder found gone or deleted.
   */
  opening: DataFolderOpening;
  /** `opening.epoch`: what an older data folder answers counts for nothing. */
  dataFolderEpoch: number;
  /** Save `next`; resolves with what a list change left beyond `app_settings.toml`. */
  replaceSettings: (next: AppSettings, options?: PersistOptions) => Promise<ListsSaved>;
  /** Persists a partial update. Returns `false` when save failed (toast already shown). */
  patchSettings: (patch: AppSettingsPatch, options?: PersistOptions) => Promise<boolean>;
  /** Reload app_settings.toml (or defaults) without persisting. */
  reloadSettings: () => Promise<void>;
  /**
   * The settings in memory are of no data folder in use: nothing saves until
   * a reload reads one's, and a read under way changes nothing.
   */
  detachSettings: () => void;
  /**
   * After an apply switched or made the data folder: start its opening. Its
   * settings load there, under the cover, and nothing of the one before is
   * saved into it. `news` is said once the cover is gone.
   */
  adoptDataFolder: (news: DataFolderNews) => void;
  /**
   * A data folder found gone or unreachable outside Settings save (e.g. Logs
   * list): bump Gate epoch, reload settings, toast. Caller closes its own modal.
   */
  reportDataFolderIntegrityFailure: (error: unknown) => Promise<void>;
  /**
   * Suspend mid-session integrity-failure handling while an in-use data folder
   * delete runs, so background refreshes cannot trigger the Gate's search.
   */
  holdIntegrityReports: () => () => void;
  /**
   * Start a new opening after the data folder in use was deleted (with no "lost" toast).
   * When `reset` is true (the folder in use), also resets the settings to the defaults.
   */
  leaveDeletedDataFolder: (options: { reset: boolean }) => void;
  /** Latest settings including in-flight patch results (sync; bypasses React render lag). */
  getSettingsSnapshot: () => AppSettings;
  /** The vault list's search for this session, saved only while Keep the vault search is on. */
  listSearch: string;
  setListSearch: (text: string) => void;
  /** Saves a search still waiting for its pause now: when the list screen goes. */
  flushListSearch: () => void;
  /** Session-only — not saved to app_settings.toml; resets when the app restarts. */
  showHiddenVaultsSession: boolean;
  setShowHiddenVaultsSession: (value: boolean) => void;
}

const AppSettingsContext = createContext<AppSettingsContextValue | null>(null);

function SettingsPersistErrorToast({ signal, error }: { signal: number; error: unknown }) {
  const { t } = useTranslation();
  const { toast, show: showToast, dismiss } = useToast();
  const errorRef = useRef(error);
  const tRef = useRef(t);
  const showToastRef = useRef(showToast);

  useEffect(() => {
    errorRef.current = error;
  }, [error]);

  useEffect(() => {
    tRef.current = t;
  }, [t]);

  useEffect(() => {
    showToastRef.current = showToast;
  }, [showToast]);

  useEffect(() => {
    if (signal === 0) return;
    const key = desktopErrorI18nKey(errorRef.current, "toast.settings_save_failed" as I18nKey);
    showToastRef.current(tRef.current(key));
  }, [signal]);

  return <Toast toast={toast} onDismiss={dismiss} className="z-[230]" />;
}

export function AppSettingsProvider({ children }: { children: ReactNode }) {
  const appSettingsService = useAppSettingsService();
  const tooNewStore = useServices().tooNew;
  const [settings, setSettings] = useState<AppSettings>(() => createDefaultAppSettings());
  /** The data folder's `[devices]`: every window names devices by them. */
  const [activation, setActivation] = useState<string | null>(null);
  const generation = useRef(0);
  const [deviceRegistry, setDeviceRegistry] = useState<DeviceRegistry>({});
  const [settingsOnDisk, setSettingsOnDisk] = useState(false);
  const [opening, setOpening] = useState<DataFolderOpening>(LAUNCH_OPENING);
  const epochRef = useRef(opening.epoch);
  const [showHiddenVaultsSession, setShowHiddenVaultsSession] = useState(false);
  const [persistErrorSignal, setPersistErrorSignal] = useState(0);
  const [persistError, setPersistError] = useState<unknown>(null);
  const settingsRef = useRef(settings);
  const settingsOnDiskRef = useRef(settingsOnDisk);
  const persistChainRef = useRef(Promise.resolve());
  const integrityHoldCountRef = useRef(0);

  useEffect(() => {
    settingsRef.current = settings;
  }, [settings]);

  useEffect(() => {
    settingsOnDiskRef.current = settingsOnDisk;
  }, [settingsOnDisk]);

  const reloadSettings = useCallback(async () => {
    const ticket = ++generation.current;
    const loaded = await appSettingsService.load();
    if (ticket !== generation.current) return;
    setSettingsOnDisk(loaded.onDisk);
    setDeviceRegistry(loaded.activation ? loaded.deviceRegistry : {});
    setActivation(loaded.activation ?? null);
    // With no data folder, the settings in memory stay: the language chosen at Setup.
    if (!loaded.onDisk) return;
    const normalized = normalizeAppSettings(loaded.settings);
    settingsRef.current = normalized;
    setSettings(normalized);
  }, [appSettingsService]);

  const notifyPersistFailed = useCallback((error: unknown) => {
    setPersistError(error);
    setPersistErrorSignal((count) => count + 1);
  }, []);

  const detachSettings = useCallback(() => {
    generation.current += 1;
    settingsOnDiskRef.current = false;
    setSettingsOnDisk(false);
  }, []);

  const startOpening = useCallback(
    (lost: boolean, news: DataFolderNews) => {
      detachSettings();
      epochRef.current += 1;
      setOpening({ epoch: epochRef.current, lost, news });
    },
    [detachSettings],
  );

  const forgetDataFolderSession = useCallback(() => {
    const defaults = createDefaultAppSettings();
    settingsRef.current = defaults;
    setSettings(defaults);
    setActivation(null);
    setDeviceRegistry({});
  }, []);

  const applyDataFolderIntegrityFailure = useCallback(
    async (error: unknown) => {
      if (integrityHoldCountRef.current > 0) return;
      if (isDataFolderGoneError(error)) forgetDataFolderSession();
      if (shouldBumpDataFolderEpoch(error)) {
        startOpening(true, {});
      } else {
        try {
          await reloadSettings();
        } catch {
          // Keep previous memory if reload also fails; still toast the original error.
        }
      }
      notifyPersistFailed(isDataFolderGoneError(error) ? dataFolderGoneRpcError() : error);
    },
    [forgetDataFolderSession, notifyPersistFailed, reloadSettings, startOpening],
  );

  const reportDataFolderIntegrityFailure = useCallback(
    async (error: unknown) => {
      if (integrityHoldCountRef.current > 0) return;
      await applyDataFolderIntegrityFailure(error);
    },
    [applyDataFolderIntegrityFailure],
  );

  const holdIntegrityReports = useCallback(() => {
    integrityHoldCountRef.current += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      integrityHoldCountRef.current = Math.max(0, integrityHoldCountRef.current - 1);
    };
  }, []);

  const leaveDeletedDataFolder = useCallback(
    ({ reset }: { reset: boolean }) => {
      if (reset) forgetDataFolderSession();
      startOpening(true, {});
    },
    [forgetDataFolderSession, startOpening],
  );

  /** After the saves before it; one asked for a data folder no longer in use is `dropped`. */
  const enqueuePersist = useCallback(<T,>(task: () => Promise<T>, dropped: T): Promise<T> => {
    const epoch = epochRef.current;
    const run = async () => (epoch === epochRef.current ? task() : dropped);
    const queued = persistChainRef.current.then(run, run);
    persistChainRef.current = queued.then(
      () => undefined,
      () => undefined,
    );
    return queued;
  }, []);

  const persistUnlocked = useCallback(
    async (next: AppSettings, options?: PersistOptions): Promise<ListsSaved> => {
      const normalized = normalizeAppSettings(next);

      if (options?.memoryOnly) {
        settingsRef.current = normalized;
        setSettings(normalized);
        return NO_LISTS_SAVED;
      }

      try {
        // No data folder yet (`onDisk: false`), or an app_settings.toml a newer
        // Upriv wrote, which nothing writes: keep the settings (locale, theme, …)
        // in memory only. Making a data folder stamps the locale, then we
        // reload that data folder's TOML.
        if (!settingsOnDiskRef.current || holdsTooNew(tooNewStore.get(), "app_settings")) {
          settingsRef.current = normalized;
          setSettings(normalized);
          return NO_LISTS_SAVED;
        }

        const ticket = generation.current;
        const saved = await appSettingsService.save(normalized, options?.lists);
        // A lost root or newer load supersedes this response.
        if (ticket !== generation.current) return saved;
        if (!saved.wrote) {
          // `wrote: false` is only the first run with no data folder. After
          // onDisk it is an integrity failure.
          if (settingsOnDiskRef.current) {
            throw new RpcError(
              "data_folder_not_found",
              "settings save did not write: data folder missing",
            );
          }
          settingsRef.current = normalized;
          setSettings(normalized);
          return NO_LISTS_SAVED;
        }
        if (options?.lists && !isEmptyAppListChanges(options.lists)) {
          // Core applied the change to the lists as the file held them: read them back.
          await reloadSettings();
        } else {
          settingsRef.current = normalized;
          setSettings(normalized);
        }
        setSettingsOnDisk(true);
        return saved;
      } catch (error) {
        await applyDataFolderIntegrityFailure(error);
        // Preserve RpcError codes for UI mapping (do not collapse to settings_save_failed).
        throw error;
      }
    },
    [appSettingsService, applyDataFolderIntegrityFailure, reloadSettings, tooNewStore],
  );

  const replaceSettings = useCallback(
    (next: AppSettings, options?: PersistOptions) =>
      enqueuePersist(() => {
        // The vault list writes `last_opened_vault` (`patchSettings`), maybe in a save queued
        // before this one: `next` never carries an older one over it.
        const { last_opened_vault } = settingsRef.current.ui;
        return persistUnlocked({ ...next, ui: { ...next.ui, last_opened_vault } }, options);
      }, NO_LISTS_SAVED),
    [enqueuePersist, persistUnlocked],
  );

  const patchSettings = useCallback(
    async (patch: AppSettingsPatch, options?: PersistOptions): Promise<boolean> => {
      return enqueuePersist(async () => {
        const current = settingsRef.current;
        const next = normalizeAppSettings({
          ...current,
          ui: patch.ui ? { ...current.ui, ...patch.ui } : current.ui,
          passwords: patch.passwords
            ? { ...current.passwords, ...patch.passwords }
            : current.passwords,
          logging: patch.logging ? { ...current.logging, ...patch.logging } : current.logging,
        });
        try {
          await persistUnlocked(next, options);
          return true;
        } catch {
          // persistUnlocked already reloaded and signaled toast
          return false;
        }
      }, false);
    },
    [enqueuePersist, persistUnlocked],
  );

  const adoptDataFolder = useCallback(
    (news: DataFolderNews) => startOpening(false, news),
    [startOpening],
  );

  const getSettingsSnapshot = useCallback(() => settingsRef.current, []);

  /**
   * Saves the vault search typed under the settings load `ticket`, after the
   * saves queued before it. A newer load or a lost data folder drops it, so
   * a search never reaches another data folder, and so does Keep the vault
   * search turned off meanwhile.
   */
  const saveListSearch = useCallback(
    (search: string, ticket: number) =>
      enqueuePersist(async () => {
        const current = settingsRef.current;
        if (ticket !== generation.current || !current.ui.vault_list_keep_search) return false;
        if (current.ui.vault_list_search === search) return true;
        try {
          await persistUnlocked(
            normalizeAppSettings({
              ...current,
              ui: { ...current.ui, vault_list_search: search },
            }),
          );
          return true;
        } catch {
          // persistUnlocked already reloaded and signaled toast
          return false;
        }
      }, false),
    [enqueuePersist, persistUnlocked],
  );

  const { listSearch, setListSearch, flushListSearch } = useVaultSearch({
    epoch: opening.epoch,
    // Until the new settings are in, the ones in memory are of the data folder before.
    saved: settingsOnDisk ? settings.ui.vault_list_search : "",
    keep: settingsOnDisk && settings.ui.vault_list_keep_search,
    save: saveListSearch,
    generation,
  });

  const value = useMemo(
    () => ({
      settings,
      settingsOnDisk,
      opening,
      dataFolderEpoch: opening.epoch,
      replaceSettings,
      patchSettings,
      reloadSettings,
      detachSettings,
      adoptDataFolder,
      reportDataFolderIntegrityFailure,
      holdIntegrityReports,
      leaveDeletedDataFolder,
      getSettingsSnapshot,
      listSearch,
      setListSearch,
      flushListSearch,
      showHiddenVaultsSession,
      setShowHiddenVaultsSession,
    }),
    [
      settings,
      settingsOnDisk,
      opening,
      replaceSettings,
      patchSettings,
      reloadSettings,
      detachSettings,
      adoptDataFolder,
      reportDataFolderIntegrityFailure,
      holdIntegrityReports,
      leaveDeletedDataFolder,
      getSettingsSnapshot,
      listSearch,
      setListSearch,
      flushListSearch,
      showHiddenVaultsSession,
    ],
  );

  useLayoutEffect(() => {
    applyDocumentTheme(settings.ui.theme);
  }, [settings.ui.theme]);

  return (
    <AppSettingsContext.Provider value={value}>
      <I18nProvider
        locale={settings.ui.locale}
        timeFormat={settings.ui.time_format}
        dateOrder={settings.ui.date_order}
      >
        <DeviceNamesProvider
          names={deviceRegistry}
          service={appSettingsService}
          activation={activation}
          onChange={setDeviceRegistry}
        >
          <ConfirmStopContext.Provider value={settings.ui.lifecycle_confirm_stop}>
            {children}
          </ConfirmStopContext.Provider>
        </DeviceNamesProvider>
        <SettingsPersistErrorToast signal={persistErrorSignal} error={persistError} />
      </I18nProvider>
    </AppSettingsContext.Provider>
  );
}

export function useAppSettingsContext(): AppSettingsContextValue {
  const ctx = useContext(AppSettingsContext);
  if (!ctx) {
    throw new Error("useAppSettingsContext must be used within AppSettingsProvider");
  }
  return ctx;
}

/**
 * Global `[passwords]` settings when rendered inside `AppSettingsProvider`,
 * falling back to defaults in isolated component tests.
 */
export function useOptionalPasswordSettings(): PasswordSettings {
  return useContext(AppSettingsContext)?.settings.passwords ?? DEFAULT_PASSWORD_SETTINGS;
}
