import { useCallback, useEffect, useRef, useState } from "react";
import { normalizeVaultListSearch, VAULT_LIST_SEARCH_PERSIST_MS } from "../domain/app-settings";
import { scheduleTimeout } from "./schedule";

export interface VaultSearchOptions {
  /** The data folder in use: the search belongs to it, and a new one starts over. */
  epoch: number;
  /** The search its settings keep: empty while `keep` is off. */
  saved: string;
  /** Keep the vault search (`ui.vault_list_keep_search`). */
  keep: boolean;
  /**
   * Saves `search` into the settings, unless the load `ticket` names was
   * overtaken by a newer one or a lost data folder by the time it runs.
   */
  save: (search: string, ticket: number) => Promise<boolean>;
  /** The settings load in use, bumped by each new load and a lost data folder. */
  generation: { readonly current: number };
}

export interface VaultSearch {
  listSearch: string;
  setListSearch: (text: string) => void;
  /** Saves a search still waiting for its pause now: when the list screen goes. */
  flushListSearch: () => void;
}

/**
 * The vault list's search for this session, held beside the app's settings so
 * it outlives the list screen. It starts from the search the data folder's
 * settings keep, and it belongs to that data folder: a switch or a lost data
 * folder drops what was typed there, and no save of it reaches another.
 *
 * While Keep the vault search is on, a change is saved once typing pauses
 * for `VAULT_LIST_SEARCH_PERSIST_MS`, or when the list screen goes. While it
 * is off nothing is saved, and the search lasts until Upriv quits. Turning it
 * off empties the saved search but keeps the one on screen; turning it on
 * saves that one at the next pause.
 */
export function useVaultSearch({
  epoch,
  saved,
  keep,
  save,
  generation,
}: VaultSearchOptions): VaultSearch {
  const [typed, setTyped] = useState<{ epoch: number; text: string } | null>(null);
  const [previous, setPrevious] = useState({ epoch, keep, saved });
  if (previous.epoch !== epoch || previous.keep !== keep || previous.saved !== saved) {
    setPrevious({ epoch, keep, saved });
    if (previous.epoch !== epoch) {
      setTyped(null);
    } else if (previous.keep && !keep && typed?.epoch !== epoch) {
      // The save that turned it off emptied the saved search: the one the
      // list restored stays on screen for the session.
      setTyped({ epoch, text: previous.saved });
    }
  }
  const listSearch = typed?.epoch === epoch ? typed.text : saved;
  const setListSearch = useCallback((text: string) => setTyped({ epoch, text }), [epoch]);

  const pending = useRef<(() => void) | null>(null);
  const flushListSearch = useCallback(() => pending.current?.(), []);
  useEffect(() => {
    if (!keep || typed?.epoch !== epoch) return;
    const next = normalizeVaultListSearch(typed.text);
    if (next === saved) return;
    const ticket = generation.current;
    const cancel = scheduleTimeout(flushListSearch, VAULT_LIST_SEARCH_PERSIST_MS);
    pending.current = () => {
      cancel();
      pending.current = null;
      if (ticket === generation.current) void save(next, ticket);
    };
    return () => {
      cancel();
      pending.current = null;
    };
  }, [typed, epoch, flushListSearch, generation, keep, save, saved]);

  return { listSearch, setListSearch, flushListSearch };
}
