import { useEffect } from "react";
import { scheduleInterval } from "./schedule";

/** While a file plays, how often that counts as activity for auto-close. */
export const MEDIA_ACTIVITY_MS = 30_000;

/**
 * Audio or video playing in the file manager is activity for auto-close: once
 * when it starts, then every {@link MEDIA_ACTIVITY_MS}. Paused is not.
 */
export function usePlaybackActivity(playing: boolean, noteActivity: () => void): void {
  useEffect(() => {
    if (!playing) return;
    noteActivity();
    return scheduleInterval(noteActivity, MEDIA_ACTIVITY_MS);
  }, [noteActivity, playing]);
}
