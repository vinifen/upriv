/**
 * Sensitive clipboard operations backed by `upriv-core`.
 *
 * Copies from password fields go through `clipboard_write_sensitive`: marked
 * sensitive by the OS, cleared automatically after
 * `[passwords].clipboard_clear_seconds` (10–600 s, default 120 s), and cleared
 * when Upriv shuts down on desktop. Rejects with `clipboard_unavailable` where
 * core has no clipboard bridge, and callers fall back to plain copying via
 * `copyMarkedOrPlain`.
 */
export interface ClipboardService {
  /** Put a password on the system clipboard with the sensitive mark and timed expiry. */
  copyPassword(text: string): Promise<void>;
  /** Check whether a tracked sensitive copy has passed its deadline and clear it now. */
  checkExpired(): Promise<boolean>;
}
