import { useSyncExternalStore } from "react";
import type { ToastState } from "./useToast";

/** A toast this young when the cover comes up was not read: it says what brought the cover up. */
const UNREAD_MS = 1_000;

/** A toast that waits for the cover to go, and the `useToast` that shows it. */
interface WaitingToast {
  owner: object;
  toast: ToastState;
  /** It tells what nothing else will, so the cover never ends it. */
  notice: boolean;
  /** When it came on screen. */
  shownAt: number | null;
}

interface CoverToasts {
  /** The cover with the icon is on screen, so no toast is. */
  covered: boolean;
  /** Once the cover is gone, the first of these shows, then the next; the notices come last. */
  waiting: readonly WaitingToast[];
}

let state: CoverToasts = { covered: false, waiting: [] };
const listeners = new Set<() => void>();

function update({ covered, waiting }: CoverToasts): void {
  const [first, ...rest] = waiting;
  const shows = !covered && first && first.shownAt === null;
  state = { covered, waiting: shows ? [{ ...first, shownAt: Date.now() }, ...rest] : waiting };
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const read = () => state;

/** Whether a toast the cover takes off the screen shows again after it. */
const returns = ({ notice, shownAt }: WaitingToast) =>
  notice || shownAt === null || Date.now() - shownAt < UNREAD_MS;

/**
 * The toasts the cover with the icon holds back. One line for the whole app:
 * each screen has a toast of its own, all in the same place, so two let go
 * together would hide one another.
 */
export const coverToasts = {
  read,
  /** The cover came up: what is on screen goes, and shows again only when it `returns`. */
  cover(): void {
    if (state.covered) return;
    const waiting = state.waiting.filter(returns).map((one) => ({ ...one, shownAt: null }));
    update({ covered: true, waiting });
  },
  uncover(): void {
    if (state.covered) update({ ...state, covered: false });
  },
  /** Under the cover: `added` shows after it, unless it was on screen and does not return. */
  wait(added: WaitingToast): void {
    if (!returns(added)) return;
    const waiting = [...state.waiting, { ...added, shownAt: null }];
    waiting.sort((a, b) => Number(a.notice) - Number(b.notice));
    update({ ...state, waiting });
  },
  /** `toast` was seen, or closed. */
  drop(toast: ToastState): void {
    if (!state.waiting.some((one) => one.toast === toast)) return;
    update({ ...state, waiting: state.waiting.filter((one) => one.toast !== toast) });
  },
  /** The screen that would show them is gone. */
  dropOf(owner: object): void {
    if (!state.waiting.some((one) => one.owner === owner)) return;
    update({ ...state, waiting: state.waiting.filter((one) => one.owner !== owner) });
  },
};

export function useCoverToasts(): CoverToasts {
  return useSyncExternalStore(subscribe, read, read);
}
