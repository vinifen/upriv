import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  DATA_FOLDER_LIST,
  choiceOfName,
  dataFolderNoticeOffer,
  type DataFolderApplied,
  type DataFolderNotice,
  type DataFolderResolveResult,
  type DataFolderSwitch,
} from "../domain";
import type { DataFolderService } from "../services";
import { scheduleInterval } from "./schedule";

/** How often Upriv looks whether a data folder it passed over is back. */
export const DATA_FOLDER_RETURNED_POLL_MS = 60_000;

export interface DataFolderNoticeView {
  /** `null` when there is nothing to say. */
  notice: DataFolderNotice | null;
  /** The data folder it offers is being opened. */
  opening: boolean;
  /** Open the data folder it offers until Upriv closes. The list stays as it is. */
  open: () => void;
  dismiss: () => void;
}

const NO_NOTICE: DataFolderNoticeView = {
  notice: null,
  opening: false,
  open: () => undefined,
  dismiss: () => undefined,
};

const DataFolderNoticeContext = createContext<DataFolderNoticeView>(NO_NOTICE);

export function DataFolderNoticeProvider({
  value,
  children,
}: {
  value: DataFolderNoticeView;
  children: ReactNode;
}) {
  return (
    <DataFolderNoticeContext.Provider value={value}>{children}</DataFolderNoticeContext.Provider>
  );
}

/** The Gate's notice, for the vault list to show. */
export function useDataFolderNotice(): DataFolderNoticeView {
  return useContext(DataFolderNoticeContext);
}

export interface UseDataFolderNoticesOptions {
  service: DataFolderService;
  /** Seeds settings an apply writes new. */
  locale: string;
  /** The offered data folder is open: load what it holds. */
  onOpened: (applied: DataFolderApplied) => void;
  onOpenFailed: (error: unknown) => void;
}

/**
 * The Gate's side: what each resolve and search answered becomes the notice,
 * and while a data folder above the one in use is away, a look now and then
 * says when it is back. Upriv never changes the data folder by itself while
 * it runs, since the other one holds other vaults.
 */
export function useDataFolderNotices({
  service,
  locale,
  onOpened,
  onOpenFailed,
}: UseDataFolderNoticesOptions): {
  view: DataFolderNoticeView;
  onResolved: (result: DataFolderResolveResult) => void;
  /** The search's switch, which the resolve after it does not repeat. */
  onSearched: (change: DataFolderSwitch | null) => void;
} {
  const [notice, setNotice] = useState<DataFolderNotice | null>(null);
  const [awaiting, setAwaiting] = useState(false);
  const [opening, setOpening] = useState(false);
  const searched = useRef<DataFolderSwitch | null>(null);
  const root = useRef<string | null>(null);

  const onSearched = useCallback((change: DataFolderSwitch | null) => {
    searched.current = change;
  }, []);

  const onResolved = useCallback((result: DataFolderResolveResult) => {
    const found = result.status === "found" ? result : null;
    const change = found?.switch ?? searched.current;
    if (found) searched.current = null;
    const sameRoot = found !== null && found.rootPath === root.current;
    root.current = found?.rootPath ?? null;
    if (found && change) setNotice({ kind: "opened", change });
    else if (!sameRoot) setNotice(null);
    setAwaiting(found?.awaiting ?? false);
  }, []);

  useEffect(() => {
    if (!awaiting) return;
    let current = true;
    let asking = false;
    const stop = scheduleInterval(() => {
      if (asking) return;
      asking = true;
      service
        .returned()
        .then(
          ({ choice, waiting }) => {
            if (!current) return;
            if (choice) setNotice({ kind: "returned", choice });
            if (!waiting) setAwaiting(false);
          },
          () => undefined,
        )
        .finally(() => {
          asking = false;
        });
    }, DATA_FOLDER_RETURNED_POLL_MS);
    return () => {
      current = false;
      stop();
    };
  }, [awaiting, service]);

  const open = () => {
    const offer = notice && dataFolderNoticeOffer(notice);
    const choice = offer && choiceOfName(offer, DATA_FOLDER_LIST);
    if (!choice || opening) return;
    setOpening(true);
    service
      .apply({ changes: { groups: {} }, open: choice, initialSettings: { locale } })
      .then(onOpened)
      .catch(onOpenFailed)
      .finally(() => setOpening(false));
  };

  return {
    view: { notice, opening, open, dismiss: () => setNotice(null) },
    onResolved,
    onSearched,
  };
}
