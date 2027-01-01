import { useEffect, useRef, useState } from "react";
import {
  chosenItemShown,
  errorDisplayI18nKey,
  formatBytes,
  isRpcError,
  OVERWRITE_REASON_I18N,
  sameChosenAddress,
  type ChosenItemRow,
  type ChosenKind,
  type ListTranslate,
  type Original,
  type OverwriteFailure,
  type OverwriteReport,
} from "../domain";
import type { JobService } from "../services";
import { useCoreJob } from "./useCoreJob";

const FAILURE_PAGE = 50;

interface OverwriteService {
  retain?(paths: string[]): void;
  pick(kind: ChosenKind): Promise<Original[]>;
  run(job: string, paths: string[], confirmation?: string): Promise<OverwriteReport>;
}

function release(items: Original[]) {
  for (const item of items) item.release?.();
}

/** A preview belongs only to the exact selection shown. Closing a running
 * window leaves its job and temporary picker grants with the list. */
export function useOverwrite(
  jobs: JobService,
  service: OverwriteService,
  t: ListTranslate,
  notify: (text: string) => void,
) {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<Original[]>([]);
  const [preview, setPreview] = useState<OverwriteReport | null>(null);
  const [limit, setLimit] = useState(FAILURE_PAGE);
  const [failures, setFailures] = useState<string[]>([]);
  const [refused, setRefused] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [picking, setPicking] = useState(false);
  const generation = useRef(0);
  const visible = useRef(false);
  const selection = useRef<Original[]>([]);
  const active = useRef(false);

  const retain = service.retain;
  useEffect(
    () => () => {
      generation.current++;
      visible.current = false;
      if (!active.current) {
        release(selection.current);
        retain?.([]);
      }
    },
    [retain],
  );

  function clear() {
    release(selection.current);
    retain?.([]);
    setFailures([]);
    setRefused([]);
    selection.current = [];
    setItems([]);
    setConfirmed(false);
    setPreview(null);
    setError("");
  }
  function close() {
    visible.current = false;
    setOpen(false);
    generation.current++;
    setPicking(false);
    if (!active.current) clear();
  }
  function failure(reason: string) {
    active.current = false;
    setConfirmed(false);
    setPreview(null);
    setError(reason);
    if (!visible.current) {
      clear();
      notify(reason);
    }
  }

  /** An item of the selection as the person knows its path. */
  function pathOf({ root, relative }: { root: number; relative: string }): string {
    const label = selection.current[root]!.label;
    const windows = /^([a-z]:|\\\\)/i.test(label);
    // The top of a drive already ends in its separator.
    const base = (windows ? label.replace(/\\/g, "/") : label).replace(/\/$/, "");
    const child = windows ? relative.replace(/\\/g, "/") : relative;
    return child ? base + "/" + child : base;
  }

  function describe(item: OverwriteFailure): string {
    const path = pathOf(item);
    const line = (item.folder ? path + "/" : path) + " — " + t(OVERWRITE_REASON_I18N[item.reason]);
    if (!item.retained) return line;
    const parent = path.lastIndexOf("/") < 0 ? path.indexOf(":") : path.lastIndexOf("/");
    const location = path.slice(0, parent + 1) + item.retained;
    return line + ". " + t("overwrite.retained", { location });
  }

  const { job, start, stop } = useCoreJob<{ writing: boolean }, OverwriteReport>(jobs, {
    onDone(report, { writing }) {
      active.current = false;
      if (!writing) {
        if (!visible.current) {
          clear();
          return;
        }
        setPreview(report);
        setLimit(FAILURE_PAGE);
        setFailures(report.failures.map(describe));
        if (report.failures.length)
          setError(t(report.entries ? "overwrite.blocked" : "overwrite.blocked_all"));
        return;
      }
      const totals = {
        removed: report.removed,
        failed: report.failures.length,
        files: report.files,
      };
      if (report.failures.length) {
        const details = report.failures.map(describe);
        const message =
          (report.stopped ? t("overwrite.stopped", totals) + " " : "") +
          t("overwrite.partial", totals);
        clear();
        setLimit(FAILURE_PAGE);
        setFailures(details);
        setError(message);
        if (report.stopped) {
          visible.current = false;
          setOpen(false);
        }
        if (!visible.current) notify(message);
        return;
      }
      close();
      notify(t(report.stopped ? "overwrite.stopped" : "overwrite.done", totals));
    },
    onFailed(cause, { writing }) {
      const code = isRpcError(cause) ? cause.code : "";
      if (code === "overwrite_changed") return failure(t("overwrite.changed"));
      // The text of `io_error` names the data folder, not the originals.
      const known = code === "io_error" ? null : errorDisplayI18nKey(cause);
      failure(t(known ?? (writing ? "overwrite.failed" : "overwrite.check_failed")));
    },
    onCancelled() {
      active.current = false;
      close();
      notify(t("overwrite.cancelled"));
    },
    onStopRefused: () => setError(t("action.stop_final")),
  });

  function measure(next: Original[]) {
    retain?.(next.map((item) => item.path));
    setFailures([]);
    setError("");
    setConfirmed(false);
    setPreview(null);
    selection.current = next;
    setItems(next);
    if (next.length)
      active.current = start({ writing: false }, (id) =>
        service.run(
          id,
          next.map((item) => item.path),
        ),
      );
  }

  async function add(pick: () => Promise<Original[]>) {
    if (active.current || picking || !visible.current) return;
    const ticket = ++generation.current;
    setPicking(true);
    setRefused([]);
    setConfirmed(false);
    try {
      const picked = await pick();
      if (ticket !== generation.current) {
        release(picked);
        return;
      }
      const reached = picked.filter(({ path }) => path);
      setRefused(picked.filter(({ path }) => !path).map(({ label }) => label));
      const next = [...selection.current];
      for (const original of reached) {
        if (next.some((item) => sameChosenAddress(item.label, original.label)))
          original.release?.();
        else next.push(original);
      }
      if (reached.length) measure(next);
    } catch {
      if (ticket === generation.current) {
        retain?.(selection.current.map((item) => item.path));
        setError(t("overwrite.pick_failed"));
      }
    } finally {
      if (ticket === generation.current) setPicking(false);
    }
  }

  const confirmable = !job && !!preview?.entries;
  const ready = confirmable && confirmed && !picking;
  return {
    open,
    close,
    show() {
      visible.current = true;
      setOpen(true);
    },
    /** The selection's lines, each with its size once the preview measured it. */
    rows: items.map(({ path, label, kind }, index): ChosenItemRow => {
      const measured = preview?.items[index];
      const { name, place } = chosenItemShown(label);
      if (!measured) return { key: path, name, place, kind };
      const found: ChosenKind = measured.folder ? "folder" : "file";
      return { key: path, name, place, kind: found, detail: formatBytes(measured.bytes) };
    }),
    preview,
    confirmed,
    setConfirmed,
    error,
    failures: failures.slice(0, limit),
    moreFailures: failures.length > limit,
    showMoreFailures: () => setLimit((current) => current + FAILURE_PAGE),
    job,
    stop,
    confirmable,
    ready,
    picking,
    add,
    /** Something may go better on a second look: a check that failed, or one
     * that left items out. */
    canRetry: !job && items.length > 0 && (!preview || preview.failures.length > 0),
    warning: t(preview?.upriv.length ? "overwrite.upriv_warning" : "overwrite.warning"),
    /** Where the selection holds vaults or backups. */
    places: preview?.upriv.map(pathOf) ?? [],
    notes: [
      refused.length ? t("overwrite.not_added", { names: refused.join(", ") }) : "",
      preview?.names ? t("overwrite.names", { count: preview.names }) : "",
      preview?.linked ? t("overwrite.linked", { count: preview.linked }) : "",
    ].filter(Boolean),
    summary: preview
      ? t("overwrite.summary", {
          items: items.length,
          files: preview.files,
          bytes: formatBytes(preview.bytes),
        })
      : "",
    progress:
      job?.writing && preview
        ? t("overwrite.count", { done: job.progress?.filesDone ?? 0, total: preview.files })
        : "",
    pick: (kind: ChosenKind) => add(() => service.pick(kind)),
    remove(index: number) {
      if (active.current || picking) return;
      items[index]?.release?.();
      measure(items.filter((_, i) => i !== index));
    },
    retry() {
      if (!active.current && !picking) measure(items);
    },
    submit() {
      if (!ready || !preview || active.current) return;
      setError("");
      setFailures([]);
      active.current = start({ writing: true }, (id) =>
        service.run(
          id,
          items.map((item) => item.path),
          preview.confirmation,
        ),
      );
    },
  };
}
export type OverwriteWindow = ReturnType<typeof useOverwrite>;
