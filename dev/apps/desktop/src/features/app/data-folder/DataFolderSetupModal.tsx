import { useCallback, useEffect, useRef, useState } from "react";
import { JobProgressBar, Modal, Select } from "@/components/ui";
import { useTranslation, type I18nKey } from "@/i18n";
import {
  JOB_ERROR_CODES,
  SUPPORTED_LOCALES,
  choiceNameLabel,
  isRpcError,
  jobStepCopy,
  newJobId,
  sessionsEndedMessage,
  type AppDistribution,
  type ChoiceName,
  type DataFolderSwitch,
  type FolderState,
  type LocaleId,
  type UnchangedName,
} from "@upriv/shared";
import {
  hereDevice,
  useDataFolderDelete,
  useDataFolderList,
  useDeviceInfo,
  type StagedDataFolderDelete,
} from "@upriv/shared/react";
import { useDeviceService, useJobService, useDataFolderService } from "@/platform/services";
import { desktopErrorI18nKey } from "@/lib/errorMessages";
import { useAppSettingsContext } from "@/features/app/settings";
import { DataFolderListSection } from "./DataFolderListSection";
import { DataFolderConfirmFooter } from "./DataFolderConfirmFooter";

const EMPTY_STAGED: readonly StagedDataFolderDelete[] = [];

/** Why the Gate blocks with the data folder list. */
export type SetupScreen =
  /** The list holds only Default, which has no data folder: Continue makes one there. */
  | { kind: "first_run"; distribution: AppDistribution }
  /**
   * The choice to open did not answer, at launch or once the data folder in
   * use was lost: a search looks for one that does.
   */
  | { kind: "choice_failed"; choice: ChoiceName; reason: FolderState };

const FIRST_RUN_BODY: Record<AppDistribution, I18nKey> = {
  portable: "modal.data_folder_setup.body_portable",
  installed: "modal.data_folder_setup.body_installed",
  dev: "modal.data_folder_setup.body_dev",
};

/** The search after the choice to open did not answer. */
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
   * answers, with the vaults that closed with a lost data folder, and the
   * folders that did not take a new name.
   */
  onConfigured: (
    change: DataFolderSwitch | null,
    ended: readonly string[],
    unchangedNames?: readonly UnchangedName[],
  ) => void;
}

/**
 * The Gate's blocking screen: the data folder list, with Continue opening
 * (or making) its first folder in one `data_folder_apply`. After the folder
 * to open did not answer, it shows the search for one that does.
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
  const {
    busy: dataFolderDeleting,
    enqueue: enqueueDataFolderDelete,
    subscribeFinished: subscribeDeleteFinished,
  } = useDataFolderDelete();
  const kind = screen?.kind ?? null;
  const failedReason = screen?.kind === "choice_failed" ? screen.reason : null;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [stagedDeletes, setStagedDeletes] =
    useState<readonly StagedDataFolderDelete[]>(EMPTY_STAGED);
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

  const { checkAgain, syncAfterRowDeleted } = list;

  useEffect(() => {
    if (!open) return;
    return subscribeDeleteFinished((event) => {
      if (event.kind === "done") syncAfterRowDeleted(event.target.row);
      else if (event.kind === "failed") checkAgain();
    });
  }, [open, checkAgain, subscribeDeleteFinished, syncAfterRowDeleted]);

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
    setStagedDeletes(EMPTY_STAGED);
    setSearch(null);
    setSearchEnded(null);
    if (!open || kind !== "choice_failed" || failedReason === "deleting") return;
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

  const stageDelete = useCallback(
    (staged: StagedDataFolderDelete) => {
      stopSearch();
      setConfirmOpen(false);
      setError(null);
      setStagedDeletes((current) => [
        ...current.filter((item) => item.target.row !== staged.target.row),
        staged,
      ]);
    },
    [stopSearch],
  );

  const unstageDelete = useCallback((row: number | null) => {
    setConfirmOpen(false);
    setError(null);
    setStagedDeletes((current) => current.filter((item) => item.target.row !== row));
  }, []);

  const hasStagedDeletes = stagedDeletes.length > 0;
  const continueBlocked = dataFolderDeleting || (!hasStagedDeletes && list.blocksPrimary);

  const requestContinue = () => {
    if (busy || continueBlocked || confirmOpen) return;
    setConfirmOpen(true);
  };

  const commitContinue = () => {
    if (busy || submitLock.current || continueBlocked) return;
    stopSearch();
    if (hasStagedDeletes) {
      const toDelete = [...stagedDeletes];
      setConfirmOpen(false);
      setError(null);
      setStagedDeletes(EMPTY_STAGED);
      enqueueDataFolderDelete(toDelete);
      return;
    }
    const gen = ++busyGen.current;
    submitLock.current = true;
    setBusy(true);
    setError(null);
    void (async () => {
      const applied = await dataFolder.apply({
        changes: list.changes,
        open: list.first ?? undefined,
        initialSettings: { locale: settings.ui.locale },
      });
      if (gen !== busyGen.current) return;
      await adoptDataFolder();
      onConfiguredRef.current(null, applied.ended, applied.unchangedNames);
    })()
      .catch((caught: unknown) => {
        if (gen !== busyGen.current) return;
        setConfirmOpen(false);
        // The folder may have changed since its check: check again.
        list.checkAgain();
        setError(t(desktopErrorI18nKey(caught, "modal.data_folder_setup.error_init")));
      })
      .finally(() => {
        if (gen !== busyGen.current) return;
        submitLock.current = false;
        setBusy(false);
      });
  };

  const endedMessage = sessionsEndedMessage(ended, t);

  return (
    <Modal
      open={open && screen !== null}
      title={t("modal.data_folder_setup.title")}
      titleIcon="folder"
      onClose={() => undefined}
      dismissible={false}
      panelClassName="max-w-2xl"
      rootClassName="z-[200]"
      footer={
        <DataFolderConfirmFooter
          busy={busy}
          blocked={continueBlocked}
          confirmOpen={confirmOpen}
          notes={hasStagedDeletes ? [] : list.gate.confirmNotes}
          extraNotes={
            hasStagedDeletes
              ? [
                  stagedDeletes.length === 1
                    ? t("modal.data_folder.apply_confirm_delete_one")
                    : t("modal.data_folder.apply_confirm_delete", { count: stagedDeletes.length }),
                ]
              : []
          }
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
        {kind === "choice_failed" && search?.state === "running" ? (
          <JobProgressBar
            progress={null}
            startedAt={search.startedAt}
            label={t("modal.data_folder_setup.searching")}
            copy={jobStepCopy(null, "modal.data_folder_setup.searching")}
          />
        ) : null}
        {kind === "choice_failed" && search?.state === "found_none" ? (
          <p role="status">{t("modal.data_folder_setup.search_found_none")}</p>
        ) : null}
        {endedMessage ? <p role="status">{endedMessage}</p> : null}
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
          onSelectSession={
            hasStagedDeletes || confirmOpen || dataFolderDeleting ? undefined : list.selectSession
          }
          disabled={busy}
          applyBusy={busy}
          fromGate
          primaryAction="continue"
          canDeleteInUse
          stagedDeletes={stagedDeletes}
          onStageDelete={stageDelete}
          onUnstageDelete={unstageDelete}
          tooNewLine={t("modal.data_folder_setup.list_too_new")}
          onEdit={onEdit}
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
    case "choice_failed":
      if (screen.reason === "deleting") {
        return (
          <p>
            {t("modal.data_folder_setup.body_choice_deleting", {
              choice: choiceNameLabel(screen.choice, t),
            })}
          </p>
        );
      }
      return (
        <p>
          {t("modal.data_folder_setup.body_choice_failed", {
            choice: choiceNameLabel(screen.choice, t),
            reason: t(`folder_list.status.${screen.reason}`),
          })}
        </p>
      );
  }
}
