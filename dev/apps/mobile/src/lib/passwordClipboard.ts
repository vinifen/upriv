import { Clipboard } from "react-native";
import { copyMarkedOrPlain, type ClipboardService } from "@upriv/shared";

/**
 * Copy a password to the system clipboard with the system's sensitive mark,
 * cleared after `[passwords].clipboard_clear_seconds` while still in place (or
 * on returning to the app if Android withheld clipboard access in the
 * background). Falls back to React Native's plain clipboard only when core
 * answers `clipboard_unavailable` (Expo Go mocks) or when rendered without
 * services.
 */
export function copySensitivePassword(
  clipboard: Pick<ClipboardService, "copyPassword"> | null,
  text: string,
): Promise<void> {
  const plain = async () => Clipboard.setString(text);
  if (!clipboard) return plain();
  return copyMarkedOrPlain(() => clipboard.copyPassword(text), plain);
}
