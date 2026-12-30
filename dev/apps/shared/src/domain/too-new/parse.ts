import type { TooNewFile, TooNewFileKind, VaultTooNew } from "./types";

const FILES = new Set<TooNewFileKind>([
  "data_folder_list",
  "app_settings",
  "state",
  "groups",
  "vault_settings",
  "persistence",
  "header",
]);

const VAULT_FILES = new Set<VaultTooNew>(["vault_settings", "persistence", "header", "state"]);

function wholeNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

/**
 * The `tooNew` of an answer. A file this Upriv does not know is left out, so
 * the screen only names what core reported.
 */
export function parseTooNewFiles(raw: unknown): TooNewFile[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item): TooNewFile[] => {
    if (typeof item !== "object" || item === null) return [];
    const body = item as Record<string, unknown>;
    const formatVersion = wholeNumber(body.formatVersion);
    const readsUpTo = wholeNumber(body.readsUpTo);
    if (
      typeof body.file !== "string" ||
      !FILES.has(body.file as TooNewFileKind) ||
      formatVersion === null ||
      readsUpTo === null
    ) {
      return [];
    }
    const vaultId = typeof body.vaultId === "string" && body.vaultId ? body.vaultId : undefined;
    return [
      {
        file: body.file as TooNewFileKind,
        ...(vaultId ? { vaultId } : {}),
        formatVersion,
        readsUpTo,
      },
    ];
  });
}

/** The `tooNew` of a `vault_list` row; `undefined` when it has none. */
export function parseVaultTooNew(raw: unknown): VaultTooNew | undefined {
  return typeof raw === "string" && VAULT_FILES.has(raw as VaultTooNew)
    ? (raw as VaultTooNew)
    : undefined;
}
