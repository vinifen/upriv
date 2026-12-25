import { formatBytes, type ListTranslate, type VaultExportInclude } from "../domain";
import { useEffect, useState } from "react";
import type { BackupService } from "../services";

interface Preview {
  vault: string;
  path: string;
  active: boolean;
  availability: "ready" | "skippable" | "refused" | "too_new";
  count: number;
  bytes: number;
}
function isPreview(row: unknown): row is Preview {
  return (
    typeof row === "object" &&
    row !== null &&
    "vault" in row &&
    typeof row.vault === "string" &&
    "path" in row &&
    typeof row.path === "string" &&
    "active" in row &&
    typeof row.active === "boolean" &&
    "availability" in row &&
    (row.availability === "ready" ||
      row.availability === "skippable" ||
      row.availability === "refused" ||
      row.availability === "too_new") &&
    "count" in row &&
    typeof row.count === "number" &&
    "bytes" in row &&
    typeof row.bytes === "number"
  );
}
function useBackupPreview(
  load: BackupService["preview"],
  target: string | number | null,
  whole: boolean,
  attempt: number,
) {
  const [rows, setRows] = useState<Preview[] | null | undefined>(null);
  useEffect(() => {
    let current = true;
    setRows(null);
    if (!load || (!whole && target === null)) return;
    const failed = () => {
      if (current) setRows(undefined);
    };
    void load(typeof target === "string" ? { id: target } : { row: target }).then((result) => {
      if (!current) return;
      if (Array.isArray(result) && result.every(isPreview)) setRows(result);
      else failed();
    }, failed);
    return () => {
      current = false;
    };
  }, [load, target, whole, attempt]);
  return rows;
}

type Scope = VaultExportInclude["backups"];

export interface BackupScopeOption {
  /** Offer to look at the folders again. */
  retry: boolean;
  /** Offer to go on without the folders that do not answer. */
  partial: { accepted: boolean } | null;
  /** Its step is still missing. */
  attention: boolean;
  /** The button that shows or hides `lines`; `null` when the card already says it all. */
  expandLabel: string | null;
  lines: string[] | null;
}

/** `shownPath` names a path core answered: a phone names a folder by where it is. */
export function useBackupScopeOptions(
  load: BackupService["preview"],
  target: string | number | null,
  whole: boolean,
  scope: Scope,
  onChange: (scope: Scope) => void,
  t: ListTranslate,
  onBlocked: (blocked: boolean) => void,
  shownPath: (path: string) => string = (path) => path,
) {
  const [attempt, retry] = useState(0);
  const [expanded, expand] = useState(false);
  const preview = useBackupPreview(load, target, whole, attempt);
  const selected =
    scope === "available_all" ? "all" : scope === "available_in_use" ? "in_use" : scope;
  const rowsOf = (value: Scope) => preview?.filter((row) => value === "all" || row.active) ?? [];
  function issue(rows: Preview[]) {
    if (rows.some((row) => row.availability === "too_new")) return t("vault.status.too_new");
    if (rows.some((row) => row.availability === "refused")) return t("backup.scope.refused");
    return null;
  }
  const isMissing = (value: Scope) => rowsOf(value).some((row) => row.availability === "skippable");
  const isFailed = (value: Scope) => preview === undefined || issue(rowsOf(value)) !== null;
  const accepted = scope !== selected;
  const blocked =
    selected !== "none" &&
    (isFailed(selected) || (isMissing(selected) && !accepted) || (!!load && preview === null));
  useEffect(() => onBlocked(blocked), [blocked, onBlocked]);
  const toggle = (ok: boolean) =>
    onChange(ok ? (selected === "all" ? "available_all" : "available_in_use") : selected);
  const refresh = () => {
    onChange(selected);
    retry((n) => n + 1);
  };
  const line = (row: Preview) =>
    [
      whole ? row.vault : null,
      shownPath(row.path),
      row.availability === "ready"
        ? t(row.count === 1 ? "backup.scope.summary_one" : "backup.scope.summary", {
            count: String(row.count),
            size: formatBytes(row.bytes),
          })
        : (issue([row]) ?? t("error.backup_unavailable")),
    ]
      .filter(Boolean)
      .join(" · ");

  /** What an option's card holds: its folders, and the step one that does not answer asks for. */
  function option(value: Scope): BackupScopeOption | null {
    const rows = rowsOf(value);
    const failed = isFailed(value);
    if (value === "none" || (!failed && rows.length === 0)) return null;
    const missing = isMissing(value);
    const chosen = value === selected;
    const open = chosen && expanded;
    return {
      retry: missing || failed,
      partial: missing && !failed ? { accepted: chosen && accepted } : null,
      attention: failed || (missing && !(chosen && accepted)),
      expandLabel:
        preview && (whole || value === "all")
          ? t(open ? "backup.scope.hide" : "backup.scope.details")
          : null,
      lines: open ? rows.map(line) : null,
    };
  }

  function details(scope: Scope) {
    if (scope === "none") return "";
    if (preview === undefined) return t("error.backup_unavailable");
    if (!preview) return t("modal.info.loading");
    const rows = rowsOf(scope);
    const problem = issue(rows);
    if (problem) return problem;
    const count = rows.reduce((n, r) => n + r.count, 0);
    const total = rows.reduce((n, r) => n + r.bytes, 0);
    const summary = t(count === 1 ? "backup.scope.summary_one" : "backup.scope.summary", {
      count: String(count),
      size: formatBytes(total),
    });
    return [
      !whole && scope === "in_use" && rows[0] ? shownPath(rows[0].path) : null,
      summary,
      rows.some((row) => row.availability === "skippable") && !(scope === selected && accepted)
        ? t("backup.scope.unavailable")
        : null,
    ]
      .filter(Boolean)
      .join("\n");
  }
  const labels = {
    none: t("backup.scope.none"),
    in_use: t(whole ? "backup.scope.active_many" : "backup.scope.active"),
    all: t("backup.scope.all"),
  };

  function empty(value: Scope) {
    return (
      value !== "none" &&
      !!preview &&
      !preview.some((row) => (value === "all" || row.active) && row.count > 0) &&
      preview.every((row) => row.availability === "ready")
    );
  }
  return { selected, toggle, refresh, option, details, labels, expanded, expand, empty };
}
