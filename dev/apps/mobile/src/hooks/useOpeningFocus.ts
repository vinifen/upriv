import { useEffect, useRef, type RefObject } from "react";
import type { TextInput } from "react-native";

/**
 * The keyboard for the empty field a window starts with: pass the returned
 * ref to that field. `open` is for a field whose component stays mounted
 * while its window is closed. A field that shows up filled keeps the keyboard
 * closed, as after a refused password.
 *
 * Android shows the dialog with FLAG_NOT_FOCUSABLE and clears that flag only
 * after Dialog.show() returns. `autoFocus` lands in that window, so the field
 * looks focused and the keyboard never opens. Inside a window already open,
 * `autoFocus` works.
 */
export function useOpeningFocus(value: string, open = true): RefObject<TextInput> {
  const ref = useRef<TextInput>(null);
  const valueRef = useRef(value);
  valueRef.current = value;
  useEffect(() => {
    if (!open || valueRef.current !== "") return;
    const id = setTimeout(() => ref.current?.focus(), 100);
    return () => clearTimeout(id);
  }, [open]);
  return ref;
}
