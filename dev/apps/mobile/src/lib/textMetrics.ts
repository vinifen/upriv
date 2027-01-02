import { useSyncExternalStore } from "react";
import { getUprivCoreNative } from "upriv-core";

/** What decided the room of a text while Upriv runs, in the order it came. */
const met: string[] = [];
const listeners = new Set<() => void>();
let mark: number | null = null;

function follow(metrics: string): void {
  const known = met.indexOf(metrics);
  const next = known >= 0 ? known : met.push(metrics) - 1;
  if (next === mark) return;
  mark = next;
  for (const listener of listeners) listener();
}

const native = getUprivCoreNative();
if (native) {
  native.addListener("onTextMetricsChange", ({ metrics }) => follow(metrics));
  follow(native.textMetrics());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * A number that stands for the phone's letter size and display size: it
 * changes with them, and comes back when they do. Null without the native
 * module.
 *
 * React Native on Android keeps the room each text took and gives it to the
 * same text again without looking at either. After a change, a text would
 * be drawn larger in the room of the smaller letters, and be cut. `Text` and
 * `AppTextInput` pass this number in a prop that shows nothing, so their texts
 * are measured again.
 */
export function useTextMetricsMark(): number | null {
  return useSyncExternalStore(subscribe, () => mark);
}
