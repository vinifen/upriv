import { useEffect, useMemo, useState } from "react";
import { Keyboard } from "react-native";

/**
 * Whether the keyboard is up for a field of the explorer: its search, or a name
 * typed in a row. Spread `explorer` and `editor` on the view of each pane, which
 * the focus of a field inside it reaches. A blur tells nothing: a field that
 * leaves the screen may give none.
 */
export function useExplorerTyping() {
  const [inExplorer, setInExplorer] = useState(false);
  const [keyboardUp, setKeyboardUp] = useState(() => Keyboard.isVisible());

  useEffect(() => {
    const listeners = [
      Keyboard.addListener("keyboardDidShow", () => setKeyboardUp(true)),
      Keyboard.addListener("keyboardDidHide", () => setKeyboardUp(false)),
    ];
    return () => listeners.forEach((listener) => listener.remove());
  }, []);

  const panes = useMemo(
    () => ({
      explorer: { onFocus: () => setInExplorer(true) },
      editor: { onFocus: () => setInExplorer(false) },
    }),
    [],
  );
  return { typing: inExplorer && keyboardUp, ...panes };
}
