import { useCallback, useEffect, useRef, useState } from "react";
import { JobProgressBar, Modal, Select } from "@/components/ui";
import { useTranslation, type I18nKey } from "@/i18n";
import {
  JOB_ERROR_CODES,
  SUPPORTED_LOCALES,
  choiceNameLabel,
  dataFolderChangeMessage,
  isRpcError,
  jobStepCopy,
  newJobId,
  type AppDistribution,
  type ChoiceName,
  type FolderState,
  type FolderSwitch,
  type LocaleId,
} from "@upriv/shared";
import {
  hereDevice,
  useDataFolderDelete,
  useDataFolderList,
  useDeviceInfo,
} from "@upriv/shared/react";
import { useDeviceService, useJobService, useDataFolderService } from "@/platform/services";
import { desktopErrorI18nKey } from "@/lib/errorMessages";
import { useAppSettingsContext } from "./AppSettingsContext";
import { DataFolderListSection } from "./DataFolderListSection";
import { DataFolderConfirmFooter } from "./DataFolderConfirmFooter";

/** Why the Gate blocks with the data folder list. */
export type SetupScreen =
  /** Default is selected and holds no data folder: Continue makes one there. */
  | { kind: "first_run"; distribution: AppDistribution }
  /**
   * The selected choice did not answer, at launch or once the data folder
   * in use was lost: a search looks for one that does.
   */
  | { kind: "selected_failed"; choice: ChoiceName; reason: FolderState };

const FIRST_RUN_BODY: Record<AppDistribution, I18nKey> = {
  portable: "modal.data_folder_setup.body_portable",
  installed: "modal.data_folder_setup.body_installed",
  dev: "modal.data_folder_setup.body_dev",
};

/** The search after the selected choice did not answer. */
type Search =
  | { state: "running"; job: string; startedAt: number }
  | { state: "found_none" }
  | { state: "stopped" };

interface DataFolderSetupModalProps {
  open: boolean;
  screen: SetupScreen | null;
  /** The vaults that ended with a lost data folder, as the resolve named them. */
  ended: readonly string[];
  /**
   * A data folder is in use: the apply, or the search's switch to one that
   * answers, with the vaults that closed with a lost data folder.
   */
  onConfigured: (change: FolderSwitch | null, ended: readonly string[]) => void;
}

/**
 * The Gate's blocking screen: the data folder list, with Continue opening
 * (or making) the folder it selects in one `data_folder_apply`. After the
 * selected folder did not answer, it shows the search for one that does.
 */
export function DataFolderSetupModal({
  open,
  screen,
  ended: resolveEnded,
  onConfigured,
}: DataFolderSetupModalProps) {
  const { t } = useTranslation();
  const dataFolder = useDataFolderService();
  const jobs = useJobService();
  const here = hereDevice(useDeviceInfo(useDeviceService()));
  const { settings, patchSettings, adoptDataFolder } = useAppSettingsContext();
  const { running: deleteRunning, subscribeFinished: subscribeDeleteFinished } =
    useDataFolderDelete();
  const dataFolderDeleting = deleteRunning !== null;
  const kind = screen?.kind ?? null;
  const failedReason = screen?.kind === "selected_failed" ? screen.reason : null;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [search, setSearch] = useState<Search | null>(null);
  /** The search's names of the vaults that ended, once it found none: they include the resolve's. */
  const [searchEnded, setSearchEnded] = useState<readonly string[] | null>(null);
  const ended = searchEnded ?? resolveEnded;
  const searchRef = useRef(search);
  searchRef.current = search;
  const submitLock = useRef(false);
  /** Bumped when a screen goes or a wait passes its limit: a late answer changes nothing. */
  const busyGen = useRef(0);
  const onConfiguredRef = useRef(onConfigured);
  onConfiguredRef.current = onConfigured;

  const list = useDataFolderList({
    service: dataFolder,
    here,
    active: open && screen !== null,
    opening: true,
    primaryAction: "continue",
  });

  const { retryStatuses } = list;

  useEffect(() => {
    if (!open) return;
    return subscribeDeleteFinished((event) => {
      if (event.kind === "failed") retryStatuses();
    });
  }, [open, retryStatuses, subscribeDeleteFinished]);

  const stopSearch = useCallback(() => {
    const current = searchRef.current;
    if (current?.state !== "running") return;
    setSearch({ state: "stopped" });
    void jobs.stop(current.job, "user").catch(() => undefined);
  }, [jobs]);

  // Each screen starts clean; the search runs once per failed launch.
  useEffect(() => {
    busyGen.current += 1;
    submitLock.current = false;
    setBusy(false);
    setError(null);
    setConfirmOpen(false);
    setSearch(null);
    setSearchEnded(null);
    if (!open || kind !== "selected_failed" || failedReason === "deleting") return;
    const gen = busyGen.current;
    const job = newJobId();
    setSearch({ state: "running", job, startedAt: Date.now() });
    dataFolder.search(job).then(
      async (result) => {
        if (gen !== busyGen.current || searchRef.current?.state !== "running") return;
        if (!result.found) {
          setSearch({ state: "found_none" });
          setSearchEnded(result.ended);
          return;
        }
        await adoptDataFolder();
        onConfiguredRef.current(result.switch, result.ended);
      },
      (caught: unknown) => {
        if (gen !== busyGen.current) return;
        if (isRpcError(caught) && caught.code === JOB_ERROR_CODES.STOPPED) return;
        setSearch({ state: "found_none" });
      },
    );
    return () => {
      const current = searchRef.current;
      if (current?.state === "running") void jobs.stop(current.job, "user").catch(() => undefined);
    };
  }, [adoptDataFolder, failedReason, jobs, kind, open, dataFolder]);

  const handleLocaleChange = useCallback(
    (locale: LocaleId) => {
      if (locale === settings.ui.locale) return;
      void patchSettings({ ui: { locale } });
    },
    [patchSettings, settings.ui.locale],
  );

  const onEdit = useCallback(() => {
    // A pick stops the search; Continue then waits only for that folder's check.
    stopSearch();
    setConfirmOpen(false);
    setError(null);
  }, [stopSearch]);

  const requestContinue = () => {
    if (busy || dataFolderDeleting || list.blocksPrimary || confirmOpen) return;
    setConfirmOpen(true);
  };

  const commitContinue = () => {
    if (busy || dataFolderDeleting || list.blocksPrimary || submitLock.current) return;
    stopSearch();
    const gen = ++busyGen.current;
    submitLock.current = true;
    setBusy(true);
    setError(null);
    void (async () => {
      const applied = await dataFolder.apply({
        changes: list.changes,
        bootstrap: { locale: settings.ui.locale },
      });
      if (gen !== busyGen.current) return;
      await adoptDataFolder();
      onConfiguredRef.current(null, applied.ended);
    })()
      .catch((caught: unknown) => {
        if (gen !== busyGen.current) return;
        setConfirmOpen(false);
        // The folder may have changed since its check: check again.
        list.retryStatuses();
        setError(t(desktopErrorI18nKey(caught, "modal.data_folder_setup.error_init")));
      })
      .finally(() => {
        if (gen !== busyGen.current) return;
        submitLock.current = false;
        setBusy(false);
      });
  };

  return (
    <Modal
      open={open && screen !== null}
      title={t("modal.data_folder_setup.title")}
      titleIcon="folder"
      onClose={() => undefined}
      dismissible={false}
      panelClassName="max-w-lg"
      rootClassName="z-[200]"
      footer={
        <DataFolderConfirmFooter
          busy={busy}
          blocked={list.blocksPrimary || dataFolderDeleting}
          confirmOpen={confirmOpen}
          noteKeys={list.gate.confirmNotes}
          onRequestPrimary={requestContinue}
          onConfirmPrimary={commitContinue}
          onCancelConfirm={() => setConfirmOpen(false)}
          onBusyTimeout={() => {
            busyGen.current += 1;
            submitLock.current = false;
            setBusy(false);
            setConfirmOpen(false);
            setError(t("loading.timed_out"));
          }}
        />
      }
      headerActions={
        <label className="flex items-center gap-1.5">
          <span className="sr-only">{t("modal.app_settings.field.locale")}</span>
          <Select
            size="sm"
            value={settings.ui.locale}
            disabled={busy}
            aria-label={t("modal.app_settings.field.locale")}
            onChange={(locale) => handleLocaleChange(locale as LocaleId)}
            options={SUPPORTED_LOCALES.map((locale) => ({
              value: locale,
              label: t(`modal.app_settings.option.locale.${locale}`),
            }))}
          />
        </label>
      }
    >
      <div
        className="space-y-3 text-sm leading-relaxed text-on-surface-variant"
        onPointerDown={() => {
          if (confirmOpen) setConfirmOpen(false);
        }}
      >
        {screen ? <SetupBody screen={screen} /> : null}
        {kind === "selected_failed" && search?.state === "running" ? (
          <JobProgressBar
            progress={null}
            startedAt={search.startedAt}
            label={t("modal.data_folder_setup.searching")}
            copy={jobStepCopy(null, "modal.data_folder_setup.searching")}
          />
        ) : null}
        {kind === "selected_failed" && search?.state === "found_none" ? (
          <p role="status">{t("modal.data_folder_setup.search_found_none")}</p>
        ) : null}
        {ended.length > 0 ? <p role="status">{dataFolderChangeMessage(null, ended, t)}</p> : null}
        {dataFolderDeleting ? (
          <p
            className="rounded-md bg-surface-container px-3 py-2 text-sm text-on-surface-variant"
            role="status"
          >
            {t("modal.data_folder.waits_delete")}
          </p>
        ) : null}
        <DataFolderListSection
          list={list}
          here={here}
          showInUse={false}
          disabled={busy}
          applyBusy={busy}
          fromGate
          canDeleteInUse
          dataFolderExporting={false}
          tooNewLine={t("modal.data_folder_setup.list_too_new")}
          onEdit={onEdit}
          onStartDelete={stopSearch}
        />
        {error ? (
          <p
            className="rounded-md bg-error-container/10 px-3 py-2 text-sm text-on-error-container"
            role="alert"
          >
            {error}
          </p>
        ) : null}
        {busy ? (
          <p className="sr-only" role="status" aria-live="polite">
            {t("modal.data_folder_setup.busy")}
          </p>
        ) : null}
      </div>
    </Modal>
  );
}

function SetupBody({ screen }: { screen: SetupScreen }) {
  const { t } = useTranslation();
  switch (screen.kind) {
    case "first_run":
      return <p>{t(FIRST_RUN_BODY[screen.distribution])}</p>;
    case "selected_failed":
      if (screen.reason === "deleting") {
        return (
          <p>
            {t("modal.data_folder_setup.body_selected_deleting", {
              choice: choiceNameLabel(screen.choice, t),
            })}
          </p>
        );
      }
      return (
        <p>
          {t("modal.data_folder_setup.body_selected_failed", {
            choice: choiceNameLabel(screen.choice, t),
            reason: t(`folder_list.status.${screen.reason}`),
          })}
        </p>
      );
  }
}
