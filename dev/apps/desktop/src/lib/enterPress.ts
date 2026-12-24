import type { KeyboardEvent } from "react";

/**
 * `onKeyDown` of a one-line field whose Enter goes to the next step. Enter
 * held down is one press, never the second one.
 */
export function onEnterPress(next: () => void) {
  return (event: KeyboardEvent) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    if (!event.repeat) next();
  };
}
