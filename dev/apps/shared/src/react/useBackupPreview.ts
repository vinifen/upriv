import { formatBytes, type ListTranslate, type VaultExportInclude } from "../domain";
import { useEffect, useState } from "react";
import type { BackupService } from "../services";

interface Preview {
  vault: string;
  path: string;
  active: boolean;
  available: boolean;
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
    "available" in row &&
    typeof row.available === "boolean" &&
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
export function useBackupScopeOptions(
  load: BackupService["preview"],
  target: string | number | null,
  whole: boolean,
  scope: Scope,
  onChange: (scope: Scope) => void,
  t: ListTranslate,
) {
  const [attempt, retry] = useState(0);
  const [expanded, expand] = useState(false);
  const preview = useBackupPreview(load, target, whole, attempt);
  const selected =
    scope === "available_all" ? "all" : scope === "available_in_use" ? "in_use" : scope;
  const visible = preview?.filter((row) => selected === "all" || row.active) ?? [];
  const missing = visible.some((row) => !row.available);
  const accepted = scope !== selected;
  const toggle = (ok: boolean) =>
    onChange(ok ? (selected === "all" ? "available_all" : "available_in_use") : selected);
  const refresh = () => {
    onChange(selected);
    retry((n) => n + 1);
  };
  const label = t(expanded ? "backup.scope.hide" : "backup.scope.details");
  const rows = visible.map((row) =>
    [
      whole ? row.vault : null,
      row.path,
      row.available
        ? t(row.count === 1 ? "backup.scope.summary_one" : "backup.scope.summary", {
            count: String(row.count),
            size: formatBytes(row.bytes),
          })
        : t("error.backup_unavailable"),
    ]
      .filter(Boolean)
      .join(" · "),
  );

  function details(scope: Scope) {
    if (scope === "none") return "";
    if (preview === undefined) return t("error.backup_unavailable");
    if (!preview) return t("modal.info.loading");
    const rows = preview.filter((row) => scope === "all" || row.active);
    const count = rows.reduce((n, r) => n + r.count, 0);
    const total = rows.reduce((n, r) => n + r.bytes, 0);
    const summary = t(count === 1 ? "backup.scope.summary_one" : "backup.scope.summary", {
      count: String(count),
      size: formatBytes(total),
    });
    return [
      !whole && scope === "in_use" ? rows[0]?.path : null,
      summary,
      rows.some((row) => !row.available) && !(scope === selected && accepted)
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
      preview.every((row) => row.available)
    );
  }
  return {
    selected,
    missing,
    accepted,
    toggle,
    refresh,
    label,
    rows,
    details,
    labels,
    expanded,
    expand,
    empty,
    failed: preview === undefined,
  };
}
