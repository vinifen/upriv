import { useSyncExternalStore } from "react";

/** One piece of work running or queued, as the quit overlay lists it. */
export interface RunningWorkItem {
  key: string;
  /** Already translated: the vault and what runs on it. */
  label: string;
  /** When core started it; `null` while queued, or when its start is not known. */
  startedAt: number | null;
  /** When Stop was asked for; `null` until then. */
  stoppingSince: number | null;
  /** False in the step it cannot stop. */
  stoppable: boolean;
  stop: () => void;
}

/** What runs now: the jobs, and how many vaults are closing. */
export interface RunningWork {
  items: readonly RunningWorkItem[];
  closing: number;
}

const IDLE: RunningWork = { items: [], closing: 0 };
let vaultWork: RunningWork = IDLE;
let dataFolderDeleteItem: RunningWorkItem | null = null;
let current: RunningWork = IDLE;
const listeners = new Set<() => void>();

function recompute(): void {
  const items = dataFolderDeleteItem ? [dataFolderDeleteItem, ...vaultWork.items] : vaultWork.items;
  current =
    items.length === 0 && vaultWork.closing === 0 ? IDLE : { items, closing: vaultWork.closing };
  for (const notify of listeners) notify();
}

/** The vault list publishes its work whenever it changes. */
export function publishRunningWork(next: RunningWork): void {
  vaultWork = next.items.length === 0 && next.closing === 0 ? IDLE : next;
  recompute();
}

/** Data folder delete publishes its job independently so the Gate also reports running work. */
export function publishDataFolderDeleteWork(item: RunningWorkItem | null): void {
  dataFolderDeleteItem = item;
  recompute();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function read(): RunningWork {
  return current;
}

/** What runs now, for the quit overlay and the work report to Electron main. */
export function useRunningWork(): RunningWork {
  return useSyncExternalStore(subscribe, read, read);
}
