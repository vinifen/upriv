import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, StyleSheet, Text, View } from "react-native";
import {
  JOB_ERROR_CODES,
  SUPPORTED_LOCALES,
  choiceNameLabel,
  isRpcError,
  jobStepCopy,
  newJobId,
  sessionsEndedMessage,
  type ChoiceName,
  type DataFolderSwitch,
  type FolderState,
  type LocaleId,
} from "@upriv/shared";
import {
  hereDevice,
  useDataFolderDelete,
  useDataFolderList,
  useDeviceInfo,
  useToast,
  type StagedDataFolderDelete,
} from "@upriv/shared/react";
import { useDeviceService, useJobService, useDataFolderService } from "@/platform/services";
import { useAppSettingsContext } from "./AppSettingsContext";
import { useTranslation } from "@/i18n";
import { mobileErrorI18nKey } from "@/lib/errorMessages";
import { useTheme } from "@/theme";
import { spacing } from "@/theme/tokens";
import { JobProgressBar, Modal, Select, type SelectOption } from "@/components/ui";
import { Toast } from "@/components/ui/Toast";
import { DataFolderListSection } from "./DataFolderListSection";
import { DataFolderConfirmFooter } from "./DataFolderConfirmFooter";
import { useDataFolderCopy } from "./useDataFolderCopy";

const EMPTY_STAGED: readonly StagedDataFolderDelete[] = [];

/** Why the Gate blocks with the data folder list. */
export type SetupScreen =
  /** The list holds only Default, which has no data folder: Continue makes one there. */
  | { kind: "first_run" }
  /**
   * The choice to open did not answer, at launch or once the data folder in
   * use was lost (a drive away, a grant gone): a search looks for one that
   * does.
   */
  | { kind: "choice_failed"; choice: ChoiceName; reason: FolderState };

/** The search after the choice to open did not answer. */
type Search =
  | { state: "running"; job: string; startedAt: number }
  | { state: "found_none" }
  | { state: "stopped" };

interface DataFolderSetupScreenProps {
  open: boolean;
  screen: SetupScreen | null;
  /** The vaults that ended with a lost data folder, as the resolve named them. */
  ended: readonly string[];
  /**
   * A data folder is in use: the apply, or the search's switch to one that
   * answers, with the vaults that closed with a lost data folder.
   */
  onConfigured: (change: DataFolderSwitch | null, ended: readonly string[]) => void;
}

/**
 * The Gate's blocking screen on a phone: the data folder list, with Continue
 * opening (or making) its first folder in one apply. It shows the search
 * after the folder to open did not answer, and copies a data folder kept in
 * the private app folder into the folder chosen, as a job with Stop.
 */
export function DataFolderSetupScreen({
  open,
  screen,
  ended: resolveEnded,
  onConfigured,
}: DataFolderSetupScreenProps) {
  const { t } = useTranslation();
  const { colors, typography } = useTheme();
  const { toast, show: showToast, dismiss: dismissToast } = useToast();
  const dataFolder = useDataFolderService();
  const jobs = useJobService();
  const here = hereDevice(useDeviceInfo(useDeviceService()));
  const { settings, patchSettings, adoptDataFolder } = useAppSettingsContext();
  const dataFolderCopy = useDataFolderCopy((stopError) =>
    showToast(t(mobileErrorI18nKey(stopError, "error.job_not_stoppable"))),
  );
  const kind = screen?.kind ?? null;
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

  const {
    busy: dataFolderDeleting,
    enqueue: enqueueDataFolderDelete,
    subscribeFinished,
  } = useDataFolderDelete();
  const list = useDataFolderList({
    service: dataFolder,
    here,
    active: open && screen !== null,
    opening: true,
    primaryAction: "continue",
  });

  const { retryStatuses, syncAfterRowDeleted } = list;
  useEffect(() => {
    if (!open) return;
    return subscribeFinished((event) => {
      if (event.kind === "done") syncAfterRowDeleted(event.target.row);
      else if (event.kind === "failed") retryStatuses();
    });
  }, [open, subscribeFinished, retryStatuses, syncAfterRowDeleted]);
  const failedReason = screen?.kind === "choice_failed" ? screen.reason : null;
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
    const job = dataFolderCopy.begin();
    void (async () => {
      const applied = await dataFolder.apply({
        changes: list.changes,
        open: list.first ?? undefined,
        bootstrap: { locale: settings.ui.locale },
        job,
      });
      if (gen !== busyGen.current) return;
      if (applied.privateRoot === "left_behind") {
        Alert.alert(
          t("modal.data_folder_setup.title"),
          t("modal.data_folder_setup.private_root_left_behind"),
        );
      }
      await adoptDataFolder();
      onConfiguredRef.current(null, applied.ended);
    })()
      .catch((caught: unknown) => {
        if (gen !== busyGen.current) return;
        setConfirmOpen(false);
        list.retryStatuses();
        // Documents was not confirmed, or the copy was stopped: the screen stays as it was.
        if (isRpcError(caught) && caught.code === JOB_ERROR_CODES.STOPPED) return;
        setError(t(mobileErrorI18nKey(caught, "modal.data_folder_setup.error_init")));
      })
      .finally(() => {
        dataFolderCopy.end();
        if (gen !== busyGen.current) return;
        submitLock.current = false;
        setBusy(false);
      });
  };

  if (!open || !screen) return null;

  const endedMessage = sessionsEndedMessage(ended, t);
  const localeOptions: SelectOption<LocaleId>[] = SUPPORTED_LOCALES.map((loc) => ({
    value: loc as LocaleId,
    label: t(`modal.app_settings.option.locale.${loc}`),
  }));

  return (
    <Modal
      open
      title={t("modal.data_folder_setup.title")}
      titleIcon="folder"
      onClose={() => undefined}
      dismissible={false}
      panelClassName="max-w-lg"
      overlay={<Toast toast={toast} onDismiss={dismissToast} />}
      headerActions={
        <View style={styles.localeSelect}>
          <Select<LocaleId>
            value={settings.ui.locale as LocaleId}
            options={localeOptions}
            onChange={handleLocaleChange}
            disabled={busy}
            size="sm"
            accessibilityLabel={t("modal.app_settings.field.locale")}
          />
        </View>
      }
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
          copy={dataFolderCopy.copy}
          onStopCopy={dataFolderCopy.stop}
        />
      }
    >
      <View style={styles.body}>
        <SetupBody screen={screen} />
        {kind === "choice_failed" && search?.state === "running" ? (
          <View style={styles.searching}>
            <JobProgressBar
              progress={null}
              startedAt={search.startedAt}
              label={t("modal.data_folder_setup.searching")}
              copy={jobStepCopy(null, "modal.data_folder_setup.searching")}
            />
          </View>
        ) : null}
        {kind === "choice_failed" && search?.state === "found_none" ? (
          <Text style={typography.bodyMuted}>{t("modal.data_folder_setup.search_found_none")}</Text>
        ) : null}
        {endedMessage ? <Text style={typography.bodyMuted}>{endedMessage}</Text> : null}
        {dataFolderDeleting ? (
          <Text style={typography.bodyMuted}>{t("modal.data_folder.waits_delete")}</Text>
        ) : null}
        <DataFolderListSection
          fromGate
          primaryAction="continue"
          canDelete
          applyBusy={busy}
          stagedDeletes={stagedDeletes}
          onStageDelete={stageDelete}
          onUnstageDelete={unstageDelete}
          list={list}
          here={here}
          showInUse={false}
          onSelectSession={
            hasStagedDeletes || confirmOpen || dataFolderDeleting ? undefined : list.selectSession
          }
          disabled={busy}
          tooNewLine={t("modal.data_folder_setup.list_too_new")}
          onEdit={onEdit}
        />
        {error ? (
          <Text
            style={[typography.body, { color: colors.onErrorContainer }]}
            accessibilityRole="alert"
          >
            {error}
          </Text>
        ) : null}
      </View>
    </Modal>
  );
}

function SetupBody({ screen }: { screen: SetupScreen }) {
  const { t } = useTranslation();
  const { typography } = useTheme();
  switch (screen.kind) {
    case "first_run":
      return <Text style={typography.bodyMuted}>{t("modal.data_folder_setup.body_android")}</Text>;
    case "choice_failed":
      if (screen.reason === "deleting")
        return (
          <Text style={typography.bodyMuted}>
            {t("modal.data_folder_setup.body_choice_deleting", {
              choice: choiceNameLabel(screen.choice, t),
            })}
          </Text>
        );
      return (
        <Text style={typography.bodyMuted}>
          {t("modal.data_folder_setup.body_choice_failed", {
            choice: choiceNameLabel(screen.choice, t),
            reason: t(`folder_list.status.${screen.reason}`),
          })}
        </Text>
      );
  }
}

const styles = StyleSheet.create({
  body: { gap: spacing.md },
  searching: { gap: spacing.xs },
  localeSelect: { flexShrink: 0, maxWidth: 256 },
});
