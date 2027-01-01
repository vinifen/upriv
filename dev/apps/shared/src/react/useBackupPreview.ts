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
    if (!whole && target === null) return;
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
  /** Offer to go on without the folders that do not answer. */
  partial: { accepted: boolean } | null;
  /** Its step is still missing. */
  attention: boolean;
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
    (isFailed(selected) || (isMissing(selected) && !accepted) || preview === null);
  useEffect(() => onBlocked(blocked), [blocked, onBlocked]);
  const toggle = (ok: boolean) =>
    onChange(ok ? (selected === "all" ? "available_all" : "available_in_use") : selected);
  const refresh = () => {
    onChange(selected);
    retry((n) => n + 1);
  };
  const place = (row: Preview) =>
    [whole ? row.vault : null, shownPath(row.path)].filter(Boolean).join(" · ");
  const summary = (count: number, bytes: number) =>
    t(count === 1 ? "backup.scope.summary_one" : "backup.scope.summary", {
      count: String(count),
      size: formatBytes(bytes),
    });
  function line(row: Preview) {
    const state =
      row.availability === "ready"
        ? summary(row.count, row.bytes)
        : t(row.availability === "too_new" ? "vault.status.too_new" : "folder_list.status.other");
    return `${place(row)} · ${state}`;
  }

  /** The step a folder that does not answer asks of an option; `null` when it needs none. */
  function option(value: Scope): BackupScopeOption | null {
    const failed = isFailed(value);
    const missing = isMissing(value);
    if (value === "none" || (!failed && !missing)) return null;
    const agreed = value === selected && accepted;
    return {
      partial: failed ? null : { accepted: agreed },
      attention: failed || !agreed,
    };
  }

  /**
   * What an option takes: its one folder and the total, or the total and then
   * a line for each folder that holds a backup or does not answer. `null`
   * until the folders answer.
   */
  function details(value: Scope): string | null {
    if (value === "none") return "";
    if (preview === undefined) return t("backup.scope.refused");
    if (!preview) return null;
    const rows = rowsOf(value);
    const listed =
      rows.length === 1
        ? rows
        : rows.filter((row) => row.count > 0 || row.availability !== "ready");
    const only = listed.length === 1 ? listed[0] : null;
    const problem = issue(rows);
    const total =
      problem ??
      summary(
        rows.reduce((n, row) => n + row.count, 0),
        rows.reduce((n, row) => n + row.bytes, 0),
      );
    const note =
      !problem && isMissing(value) && !(value === selected && accepted)
        ? t("backup.scope.unavailable")
        : null;
    return [only && place(only), total, note, ...(only ? [] : listed.map(line))]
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
  return { selected, toggle, refresh, option, details, labels, empty };
}
