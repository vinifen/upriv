import { copyMarkedOrPlain, type ClipboardService } from "@upriv/shared";

/**
 * Copy a password to the system clipboard with the system's sensitive mark,
 * cleared after `[passwords].clipboard_clear_seconds` and on desktop shutdown
 * while still in place. Falls back to the plain browser clipboard only when
 * core answers `clipboard_unavailable` (e.g. macOS) or when rendered without
 * services.
 */
export function copySensitivePassword(
  clipboard: Pick<ClipboardService, "copyPassword"> | null,
  text: string,
): Promise<void> {
  const plain = () => navigator.clipboard.writeText(text);
  if (!clipboard) return plain();
  return copyMarkedOrPlain(() => clipboard.copyPassword(text), plain);
}
