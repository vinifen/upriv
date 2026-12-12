import type { TooNewFile } from "../../domain/too-new";

/**
 * Core's set of files a newer Upriv wrote, as its latest answer carried it.
 * Every `data_folder_resolve` and `vault_list` answer holds the whole set
 * (`tooNew`), so the services that read those answers set it here, and the
 * screens that name such a file read it (`useTooNewFiles`).
 */
export interface TooNewStore {
  /** The set an answer carried. */
  set(files: readonly TooNewFile[]): void;
  /** The latest set; the same array until a set that differs. */
  get(): readonly TooNewFile[];
  subscribe(listener: () => void): () => void;
}

const NONE: readonly TooNewFile[] = [];

function sameFiles(left: readonly TooNewFile[], right: readonly TooNewFile[]): boolean {
  return (
    left.length === right.length &&
    left.every((file, index) => {
      const other = right[index];
      return (
        file.file === other.file &&
        file.vaultId === other.vaultId &&
        file.formatVersion === other.formatVersion &&
        file.readsUpTo === other.readsUpTo
      );
    })
  );
}

export function createTooNewStore(): TooNewStore {
  let files = NONE;
  const listeners = new Set<() => void>();
  return {
    set(next) {
      if (sameFiles(files, next)) return;
      files = next.length === 0 ? NONE : [...next];
      for (const listener of listeners) listener();
    },
    get: () => files,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
