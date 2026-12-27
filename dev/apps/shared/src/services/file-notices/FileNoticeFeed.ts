import type { FileNotice } from "../../domain/file-notices";

/**
 * The file notices core carried in its answers (`data_folder_resolve`,
 * `vault_list`, `vault_sessions_ended`), on their way to the one place that
 * shows them. Core hands
 * each notice to one answer only, so the services that read those answers
 * push every notice here, whoever asked: an answer read for its path (Info,
 * settings) never loses one.
 */
export interface FileNoticeFeed {
  /** Hand over what an answer carried. */
  push(notices: readonly FileNotice[]): void;
  /**
   * Show what waits, then each later push. One listener at a time: a second
   * subscribe replaces the first.
   */
  subscribe(listener: (notices: FileNotice[]) => void): () => void;
}

export function createFileNoticeFeed(): FileNoticeFeed {
  let waiting: FileNotice[] = [];
  let listener: ((notices: FileNotice[]) => void) | null = null;
  return {
    push(notices) {
      if (notices.length === 0) return;
      if (listener) listener([...notices]);
      else waiting = [...waiting, ...notices];
    },
    subscribe(next) {
      listener = next;
      if (waiting.length > 0) {
        const pending = waiting;
        waiting = [];
        next(pending);
      }
      return () => {
        if (listener === next) listener = null;
      };
    },
  };
}
