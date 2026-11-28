import type { DeleteMode } from "../delete-mode";

/** What the Delete vault window asks for (`vault_delete`). */
export interface VaultDeleteRequest {
  /** How the files go. On a delete that did not finish, the recorded mode wins. */
  mode: DeleteMode;
  /** The backups this vault wrote outside the data folder go too. */
  outsideBackups: boolean;
}

/** What a delete did with the backups a vault keeps outside the data folder. */
export type OutsideBackupsOutcome = "none" | "kept" | "removed" | "failed";

export interface VaultDeleteOutcome {
  outside: OutsideBackupsOutcome;
  /** The folder those backups are in. Null when the vault keeps none outside. */
  folder: string | null;
}

/** `vault_delete`. */
export function parseVaultDeleteOutcome(raw: unknown): VaultDeleteOutcome {
  const record = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const outside = record.outside;
  const folders = Array.isArray(record.folders) ? record.folders : [];
  return {
    outside: outside === "kept" || outside === "removed" || outside === "failed" ? outside : "none",
    folder: typeof folders[0] === "string" ? folders[0] : null,
  };
}
