import { useSyncExternalStore } from "react";
import type { TooNewFile } from "../domain";
import type { TooNewStore } from "../services";

/** Core's set of files a newer Upriv wrote, as the latest answer carried it. */
export function useTooNewFiles(store: TooNewStore): readonly TooNewFile[] {
  return useSyncExternalStore(store.subscribe, store.get, store.get);
}
