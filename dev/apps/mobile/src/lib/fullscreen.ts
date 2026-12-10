type LeaveListener = () => void;

const listeners = new Set<LeaveListener>();

/** Leave full screen, when an image or a video fills it, so what Upriv shows next is seen. */
export function leaveFullscreen(): void {
  for (const listener of listeners) listener();
}

/** A viewer that fills the screen leaves it when {@link leaveFullscreen} is called. */
export function subscribeLeaveFullscreen(listener: LeaveListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
