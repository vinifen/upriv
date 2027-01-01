import { useEffect, useRef, useState } from "react";
import {
  DATA_FOLDER_LIST,
  choiceOfName,
  dataFolderNewsToast,
  delayMs,
  type Choice,
  type ChoiceName,
  type DataFolderChoice,
  type DataFolderNews,
  type DataFolderOpening,
  type DataFolderResolveResult,
  type DataFolderSetupScreen,
  type DataFolderSwitch,
  type ListTranslate,
} from "../domain";
import type { I18nKey } from "../i18n";
import type { DataFolderService } from "../services";
import type { DataFolderListing } from "./DataFolderListing";
import { useDataFolderNotices, type DataFolderNoticeView } from "./DataFolderNotice";
import { useOpeningCover, type OpeningCoverPhase } from "./useOpeningCover";
import { useOperationLimit } from "./useOperationLimit";

/** Where an opening ended. */
type Stage =
  | { kind: "open"; choice: ChoiceName | null }
  /** The data folder list, for the person to choose. */
  | ({ kind: "setup" } & DataFolderSetup)
  /** No list to choose from: core does not answer, or the environment sets the data folder. */
  | { kind: "stuck"; message: string };

/** The data folder list, and why it shows. */
export interface DataFolderSetup {
  screen: DataFolderSetupScreen;
  /** The vaults that ended with a lost data folder. */
  ended: readonly string[];
}

/** An opening that passed its limit. */
const TIMED_OUT = Symbol("timed out");

export interface UseDataFolderGateOptions {
  service: DataFolderService;
  /** The opening under way, or the last one. Every way into a data folder starts a new one. */
  opening: DataFolderOpening;
  /** Seeds the settings a resolve or an apply writes new. */
  locale: string;
  /** Read the settings of the data folder in use. */
  reloadSettings: () => Promise<void>;
  /** None opened: nothing saves until one does, and a late read of one changes nothing. */
  detachSettings: () => void;
  /** Core has another data folder in use: start its opening. */
  adoptDataFolder: (news: DataFolderNews) => void;
  /** False until core runs, and once it ended. */
  coreReady?: boolean;
  /**
   * How long a window takes to close where it shows over the cover (a phone).
   * The new settings wait for it, so they never change the one that closes.
   */
  windowCloseMs?: number;
  /** How long the app has shown the icon when this mounts. */
  sinceLaunch: () => number;
  errorText: (error: unknown, fallback: I18nKey) => string;
  t: ListTranslate;
  showToast: (message: string, durationMs?: number) => void;
}

export interface DataFolderGateView {
  cover: {
    phase: OpeningCoverPhase;
    /** What it says under the icon; `null` while the opening is still quick. */
    line: string | null;
    /** Why nothing opens, with Retry. */
    stuck: string | null;
    retry: () => void;
  };
  /** The app under the Gate takes no touch and no key. */
  blocked: boolean;
  /** The data folder list, while none is in use. */
  setup: DataFolderSetup | null;
  /** The list opened a data folder; `change` is the switch of its search. */
  onSetupOpened: (change: DataFolderSwitch | null, news: DataFolderNews) => void;
  listing: DataFolderListing | null;
  notice: DataFolderNoticeView;
  /** The data folder the environment sets, until the person closes its notice. */
  envFolder: string | null;
  dismissEnvFolder: () => void;
}

/**
 * The Gate of both apps: it opens the data folder in use, at launch and after
 * every switch, loss, or delete, under one cover with the icon. The cover
 * goes once the settings, the vaults, and the groups of that data folder
 * answered, so nothing of it changes in sight, and what the change has to say
 * is said after it, in the new language.
 *
 * An opening that fails goes back to the data folder opened before, once and
 * for this run only, so the order of the list stays. With none to go back to,
 * the list shows. Only a choice that did not answer as a data folder has its
 * screen search for another: for one that answered and did not open, a search
 * would find the same one.
 */
export function useDataFolderGate(options: UseDataFolderGateOptions): DataFolderGateView {
  const { service, opening, locale, coreReady = true, sinceLaunch, t } = options;
  const { epoch } = opening;
  const latest = useRef(options);
  latest.current = options;

  const {
    view: notice,
    onResolved,
    onSearched,
  } = useDataFolderNotices({
    service,
    locale,
    onOpened: ({ ended }) => options.adoptDataFolder({ done: "opened", ended }),
    onOpenFailed: (error) =>
      options.showToast(options.errorText(error, "modal.data_folder_setup.error_init")),
  });

  const [settled, setSettled] = useState<{ epoch: number; stage: Stage } | null>(null);
  const [asked, setAsked] = useState<{ epoch: number; listing: DataFolderListing } | null>(null);
  const [attempt, setAttempt] = useState(0);
  /** One more with each thing that gets the whole limit: an opening, and the way back from it. */
  const [leg, setLeg] = useState(0);
  const [envFolder, setEnvFolder] = useState<string | null>(null);
  /** The last data folder that opened whole: where a failed switch goes back to. */
  const last = useRef<Choice<DataFolderChoice> | null>(null);
  /** Ends the wait under way with an error. */
  const giveUp = useRef<((reason: unknown) => void) | null>(null);

  // Of an older opening, neither counts: a new one is under the cover from its first render.
  const stage = settled?.epoch === epoch ? settled.stage : null;
  const listing = asked?.epoch === epoch && stage?.kind !== "setup" ? asked.listing : null;
  const covered = !coreReady || stage === null || stage.kind === "stuck";
  const cover = useOpeningCover(covered, t("loading.opening_data_folder"), sinceLaunch);

  useEffect(() => {
    let live = true;
    const { lost, news } = opening;
    if (lost) last.current = null;
    setLeg((current) => current + 1);

    const settle = (next: Stage) => setSettled({ epoch, stage: next });
    const setUp = (screen: DataFolderSetupScreen, ended: readonly string[]) => {
      latest.current.detachSettings();
      settle({ kind: "setup", screen, ended: endedWith(ended) });
    };
    const stuck = (error: unknown) =>
      settle({
        kind: "stuck",
        message:
          error === TIMED_OUT
            ? latest.current.t("loading.timed_out")
            : latest.current.errorText(error, "error.service_unavailable"),
      });
    /** What `work` answers, unless the wait is given up first. */
    const answerOf = <T>(work: Promise<T>) =>
      new Promise<T>((resolve, reject) => {
        giveUp.current = reject;
        work.then(resolve, reject);
      });
    const endedWith = (names: readonly string[]) => [...new Set([...(news.ended ?? []), ...names])];

    /** `failed` did not open: back to the one before, or the list on `screen`. */
    const goBack = async (
      failed: ChoiceName,
      screen: DataFolderSetupScreen,
      ended: readonly string[],
    ) => {
      const open = last.current;
      last.current = null;
      if (open !== null) {
        setLeg((current) => current + 1);
        try {
          const applied = await answerOf(
            service.apply({
              changes: { groups: {} },
              open,
              initialSettings: { locale: latest.current.locale },
            }),
          );
          if (!live) return;
          latest.current.adoptDataFolder({
            wentBackFrom: failed,
            ended: endedWith([...ended, ...applied.ended]),
            unchangedNames: news.unchangedNames,
          });
          return;
        } catch {
          // It does not open either.
          if (!live) return;
        }
      }
      setUp(screen, ended);
    };

    void (async () => {
      const { windowCloseMs = 0 } = latest.current;
      if (epoch > 0 && windowCloseMs > 0) await delayMs(windowCloseMs);
      if (!live) return;
      let found: DataFolderResolveResult;
      try {
        found = await answerOf(
          service.resolve({ initialSettings: { locale: latest.current.locale } }),
        );
      } catch (error) {
        if (live) stuck(error);
        return;
      }
      if (!live) return;
      onResolved(found);
      if (found.status === "needs_setup") {
        setUp({ kind: "first_run", distribution: found.distribution }, found.ended);
        return;
      }
      const { choice } = found;
      if (found.status === "choice_failed") {
        const { reason, ended } = found;
        await goBack(found.choice, { kind: "choice_failed", choice: found.choice, reason }, ended);
        return;
      }
      try {
        await answerOf(latest.current.reloadSettings());
        if (!live) return;
        await answerOf(
          new Promise<void>((resolve, reject) =>
            setAsked({ epoch, listing: { done: resolve, failed: reject } }),
          ),
        );
      } catch (error) {
        if (!live) return;
        if (choice) await goBack(choice, { kind: "open_failed", choice }, []);
        else stuck(error);
        return;
      }
      if (!live) return;
      last.current = choice && choiceOfName(choice, DATA_FOLDER_LIST);
      setEnvFolder(found.source === "explicit" ? found.rootPath : null);
      settle({ kind: "open", choice });
    })();
    return () => {
      live = false;
    };
  }, [attempt, epoch, onResolved, opening, service]);

  const { timedOut } = useOperationLimit(stage === null, leg);
  useEffect(() => {
    if (timedOut) giveUp.current?.(TIMED_OUT);
  }, [timedOut]);

  const told = useRef<DataFolderOpening | null>(null);
  useEffect(() => {
    if (cover.phase !== "gone" || stage === null || stage.kind === "stuck") return;
    if (told.current === opening) return;
    told.current = opening;
    const { news } = opening;
    const toast =
      stage.kind === "open"
        ? dataFolderNewsToast(news, stage.choice, latest.current.t)
        : dataFolderNewsToast({ unchangedNames: news.unchangedNames }, null, latest.current.t);
    if (toast) latest.current.showToast(toast.message, toast.durationMs);
  }, [cover.phase, opening, stage]);

  const up = cover.phase === "up";
  return {
    cover: {
      phase: cover.phase,
      line: cover.line,
      stuck: stage?.kind === "stuck" ? stage.message : null,
      retry: () => {
        setSettled(null);
        setAttempt((current) => current + 1);
      },
    },
    blocked: up || stage?.kind !== "open",
    setup: stage?.kind === "setup" && !up ? stage : null,
    onSetupOpened: (change, news) => {
      onSearched(change);
      options.adoptDataFolder(news);
    },
    listing,
    notice,
    envFolder: stage?.kind === "open" && !up ? envFolder : null,
    dismissEnvFolder: () => setEnvFolder(null),
  };
}
