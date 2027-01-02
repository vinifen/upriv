import { useEffect, useRef, useState } from "react";
import {
  appFolderLists,
  appListChanges,
  appSettingsEqual,
  listsSavedNotice,
  normalizeAppSettings,
  shouldBumpDataFolderEpoch,
  type AppListChanges,
  type AppSettings,
  type DeviceId,
  type ListsSaved,
} from "../domain";
import type { I18nKey } from "../i18n/catalog";
import type { I18nParams } from "../i18n/types";
import type { FolderListService } from "../services";
import { useCloseOnLostSettings } from "./useCloseOnLostSettings";
import { useCloseQuestion } from "./useCloseQuestion";
import { useFolderSessionDraft } from "./useFolderSessionDraft";
import { useSettingsSave } from "./useSettingsSave";

type Translate = (key: I18nKey, params?: I18nParams) => string;

/** What the window uses of each app's settings context. */
export interface AppSettingsSource {
  settings: AppSettings;
  settingsOnDisk: boolean;
  dataFolderEpoch: number;
  replaceSettings: (next: AppSettings, options: { lists: AppListChanges }) => Promise<ListsSaved>;
  getSettingsSnapshot: () => AppSettings;
  showHiddenVaultsSession: boolean;
  setShowHiddenVaultsSession: (show: boolean) => void;
  reportDataFolderIntegrityFailure: (error: unknown) => Promise<void>;
}

export interface AppSettingsDraftOptions {
  open: boolean;
  onClose: () => void;
  source: AppSettingsSource;
  folderLists: FolderListService;
  hereId: DeviceId | null;
  /** A vault is open: this device's unlocked folders keep their rows and choice. */
  hasOpenVault: boolean;
  /** List toast. */
  onNotice: (message: string, durationMs?: number) => void;
  /** A vault's display name, by id. */
  vaultName: (vaultId: string) => string;
  t: Translate;
  /** The texts of the language a save leaves the app in. */
  textsOf: (locale: AppSettings["ui"]["locale"]) => Translate | Promise<Translate>;
  errorKey: (error: unknown) => I18nKey;
}

interface AppValues {
  settings: AppSettings;
  showHidden: boolean;
}

const WINDOW_KEY = "app";

/**
 * The draft of App settings and its save: the settings with the folder lists,
 * then the choices of this run in those lists, then Show hidden vaults, which
 * lasts until Upriv closes. Each part is saved on its own, so after a failure
 * only what did not save is still unsaved.
 */
export function useAppSettingsDraft(options: AppSettingsDraftOptions) {
  const { open, onClose, source, folderLists, hereId, hasOpenVault, onNotice, t } = options;
  const { settings, settingsOnDisk, showHiddenVaultsSession } = source;
  const latest = useRef(options);
  latest.current = options;
  const [draft, setDraft] = useState<AppSettings | null>(null);
  /**
   * The settings as the window opened or last saved them. A save sends the
   * lists' change from here, so a switch core made meanwhile stays.
   */
  const [saved, setSaved] = useState<AppSettings | null>(null);
  const [showHidden, setShowHidden] = useState(showHiddenVaultsSession);
  const save = useSettingsSave<AppValues>({
    windowKey: open ? WINDOW_KEY : null,
    dataFolderEpoch: source.dataFolderEpoch,
    onNotice,
    timedOut: t("error.operation_timed_out"),
  });
  const keptValues = useRef(save.values);
  keptValues.current = save.values;

  useEffect(() => {
    if (!open) {
      setDraft(null);
      setSaved(null);
      return;
    }
    const { settings, showHiddenVaultsSession } = latest.current.source;
    const kept = keptValues.current;
    setSaved(settings);
    setDraft(kept?.settings ?? settings);
    setShowHidden(kept?.showHidden ?? showHiddenVaultsSession);
  }, [open]);

  const form = draft ?? settings;
  const base = saved ?? settings;
  const session = useFolderSessionDraft({
    service: folderLists,
    open,
    vault: null,
    hereId,
    saved: appFolderLists(base),
    draft: appFolderLists(form),
    onEdit: () => edited(),
  });
  const settingsDirty = form !== base && !appSettingsEqual(form, base);
  const dirty =
    draft !== null && (settingsDirty || session.dirty || showHidden !== showHiddenVaultsSession);
  const question = useCloseQuestion({
    dirty,
    saving: save.saving,
    onClose,
    onDiscard: save.edited,
  });
  const edited = () => {
    question.keepEditing();
    save.edited();
  };

  const patch = <S extends keyof AppSettings>(section: S, change: Partial<AppSettings[S]>) => {
    edited();
    setDraft((current) =>
      current ? { ...current, [section]: { ...current[section], ...change } } : current,
    );
  };

  const submit = () => {
    if (!dirty || save.busy) return;
    const next = normalizeAppSettings(form);
    const lists = appListChanges(base, next, hereId, { unlockedHere: hasOpenVault });
    save.run(
      { settings: next, showHidden },
      async ({ waiting, showing }) => {
        const { source, textsOf, vaultName } = latest.current;
        const inSaved = await textsOf(next.ui.locale);
        const done = inSaved("toast.app_settings_saved");
        let notice: string | null = null;
        if (settingsDirty) {
          notice = listsSavedNotice(
            await source.replaceSettings(next, { lists }),
            inSaved,
            vaultName,
          );
          if (!waiting()) return { done, notice };
          if (showing()) {
            const now = source.getSettingsSnapshot();
            setSaved(now);
            setDraft(now);
          }
        }
        try {
          await session.commit(null);
        } catch (error) {
          if (shouldBumpDataFolderEpoch(error)) {
            void source.reportDataFolderIntegrityFailure(error);
          }
          throw error;
        }
        if (waiting()) source.setShowHiddenVaultsSession(showHidden);
        return { done, notice };
      },
      (error) => {
        const { t, errorKey, onClose } = latest.current;
        if (!shouldBumpDataFolderEpoch(error)) return t(errorKey(error));
        // The data folder is gone: the settings context says so, and the Gate takes over.
        onClose();
        return null;
      },
    );
  };

  // A data folder lost under the window: the Gate's list takes its place. On a first run, or
  // after a first load that failed, the settings are not on the disk and the window stays.
  useCloseOnLostSettings(open, settingsOnDisk, onClose);

  return {
    form,
    base,
    patch,
    showHidden,
    setShowHidden: (show: boolean) => {
      edited();
      setShowHidden(show);
    },
    sessions: session.drafts,
    dirty,
    save,
    question,
    submit,
  };
}
