import { useEffect, type RefObject } from "react";
import type { TextInput } from "react-native";
import type { ExplorerSearch } from "@upriv/shared/react";

/**
 * Puts the cursor in the search field once a button opened its bar, also on
 * mount: the empty editor's Find files shows a hidden explorer with its bar open.
 *
 * It waits a frame: Android focuses a field in the frame that brings it, but
 * does not open the keyboard for it.
 */
export function useExplorerSearchFocus(
  { focusRef, focusTick }: Pick<ExplorerSearch, "focusRef" | "focusTick">,
  open: boolean,
  inputRef: RefObject<TextInput>,
): void {
  useEffect(() => {
    if (!open || !focusRef.current) return;
    const frame = requestAnimationFrame(() => {
      focusRef.current = false;
      inputRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [focusRef, focusTick, inputRef, open]);
}
