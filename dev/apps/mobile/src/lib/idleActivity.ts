type ActivityListener = () => void;

const listeners = new Set<ActivityListener>();

/**
 * A touch or keystroke inside Upriv, or audio or video playing in the file
 * manager. Focus, returning to the app, and paused playback are not activity.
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
