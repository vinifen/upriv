import type { FileNotice, FileNoticeKind, NoticeFile } from "./types";

const KINDS = new Set<FileNoticeKind>([
  "quarantined",
  "missing",
  "record_unreadable",
  "disk_error",
  "changes_lost",
  "backups_stayed",
]);
const FILES = new Set<NoticeFile>([
  "app_settings",
  "vault_settings",
  "groups",
  "data_folder_list",
  "state",
  "persistence",
  "blob",
  "backup",
]);

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * The `fileNotices` of an answer. A notice this Upriv does not know is left
 * out, so the toasts only ever say what core did.
 */
export function parseFileNotices(raw: unknown): FileNotice[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item): FileNotice[] => {
    if (typeof item !== "object" || item === null) return [];
    const body = item as Record<string, unknown>;
    if (
      typeof body.kind !== "string" ||
      !KINDS.has(body.kind as FileNoticeKind) ||
      typeof body.file !== "string" ||
      !FILES.has(body.file as NoticeFile)
    ) {
      return [];
    }
    const vaultId = text(body.vaultId);
    const vaultName = text(body.vaultName);
    const renamedTo = text(body.renamedTo);
    const folder = text(body.folder);
    return [
      {
        kind: body.kind as FileNoticeKind,
        file: body.file as NoticeFile,
        ...(vaultId ? { vaultId } : {}),
        ...(vaultName ? { vaultName } : {}),
        ...(renamedTo ? { renamedTo } : {}),
        ...(folder ? { folder } : {}),
        ...(typeof body.count === "number" ? { count: body.count } : {}),
      },
    ];
  });
}
