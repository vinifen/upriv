import { Clipboard } from "react-native";

/**
 * Copy text that is not secret (a folder's path) to the clipboard, plainly:
 * no sensitive mark, and nothing clears it. `false` when the system refused.
 */
export function copyPlainText(text: string): boolean {
  try {
    Clipboard.setString(text);
    return true;
  } catch {
    return false;
  }
}
