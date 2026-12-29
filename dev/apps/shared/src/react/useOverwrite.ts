import { useEffect, useRef, useState } from "react";
import { formatBytes, type ListTranslate, type Original, type OverwriteReport } from "../domain";
import type { JobService } from "../services";
import { useCoreJob } from "./useCoreJob";

const FAILURE_PAGE = 50;

interface OverwriteService {
  retain?(paths: string[]): void;
  pick(folder: boolean): Promise<Original[]>;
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

  const { job, start, stop } = useCoreJob<{ writing: boolean }, OverwriteReport>(jobs, {
    onDone(report, { writing }) {
      active.current = false;
      if (!writing) {
        if (visible.current) setPreview(report);
        else clear();
        return;
      }
      const totals = {
        removed: report.removed,
        failed: report.failures.length,
        files: report.files,
      };
      if (report.failures.length) {
        const details = report.failures.map(({ root, relative, folder, retained }) => {
          const label = selection.current[root]!.label;
          const windows = /^[a-z]:/i.test(label);
          const base = windows ? label.replace(/\\/g, "/") : label;
          const child = windows ? relative.replace(/\\/g, "/") : relative;
          const path = child ? base + "/" + child : base;
          const name = folder ? path + "/" : path;
          if (!retained) return name;
          const parent = path.lastIndexOf("/") < 0 ? path.indexOf(":") : path.lastIndexOf("/");
          const location = path.slice(0, parent + 1) + retained;
          return name + " — " + t("overwrite.retained", { location });
        });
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
    onFailed: (_, { writing }) => failure(t(writing ? "overwrite.failed" : "overwrite.refused")),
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
    setConfirmed(false);
    try {
      const picked = await pick();
      if (ticket !== generation.current) {
        release(picked);
        return;
      }
      const next = [...selection.current];
      for (const original of picked) {
        if (next.some((item) => item.path === original.path || item.label === original.label))
          original.release?.();
        else next.push(original);
      }
      if (picked.length) measure(next);
    } catch {
      if (ticket === generation.current) {
        retain?.(selection.current.map((item) => item.path));
        setError(t("overwrite.pick_failed"));
      }
    } finally {
      if (ticket === generation.current) setPicking(false);
    }
  }

  const ready = !!preview && confirmed && !job && !picking;
  return {
    open,
    close,
    show() {
      visible.current = true;
      setOpen(true);
    },
    items,
    preview,
    confirmed,
    setConfirmed,
    error,
    failures: failures.slice(0, limit),
    moreFailures: failures.length > limit,
    showMoreFailures: () => setLimit((current) => current + FAILURE_PAGE),
    job,
    stop,
    ready,
    picking,
    add,
    warning: items.some(({ path }) => /(?:^|[/\\])\.upriv[/\\]?$/i.test(path))
      ? t("overwrite.upriv_warning")
      : t("overwrite.warning"),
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
    pick: (folder: boolean) => add(() => service.pick(folder)),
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
