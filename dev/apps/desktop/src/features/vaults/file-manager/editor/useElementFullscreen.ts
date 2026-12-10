import { useCallback, useEffect, useState, type RefObject } from "react";
import { leaveFullscreen } from "@/lib/fullscreen";

/**
 * Whether `target` fills the screen, and the toggle that puts it there or
 * brings it back. Esc and the player's own button leave too; the state
 * follows `fullscreenchange`. Its file manager hidden (`active` false) leaves
 * full screen, so what Upriv shows next is seen.
 */
export function useElementFullscreen(target: RefObject<Element | null>, active: boolean) {
  const [fullscreen, setFullscreen] = useState(false);

  useEffect(() => {
    const follow = () => {
      const shown = document.fullscreenElement;
      setFullscreen(shown != null && shown === target.current);
    };
    follow();
    document.addEventListener("fullscreenchange", follow);
    return () => document.removeEventListener("fullscreenchange", follow);
  }, [target]);

  useEffect(() => {
    const shown = document.fullscreenElement;
    if (!active && shown != null && shown === target.current) leaveFullscreen();
  }, [active, target]);

  const toggle = useCallback(() => {
    if (document.fullscreenElement) leaveFullscreen();
    else void target.current?.requestFullscreen().catch(() => undefined);
  }, [target]);

  return { fullscreen, toggle };
}
