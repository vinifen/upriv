type ActivityListener = () => void;

const listeners = new Set<ActivityListener>();

/**
 * Activity that is no click, key, or scroll: audio or video playing in the
 * file manager. Paused playback is not activity.
 */
export function noteIdleActivity(): void {
  for (const listener of listeners) listener();
}

export function subscribeIdleActivity(listener: ActivityListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
