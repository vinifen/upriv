import { expect, it, vi } from "vitest";
import {
  applyImportFrame,
  dropResolvedPending,
  planPendingImport,
  unresolvedPathsForImports,
  type ActiveImportWrite,
} from "../../file-tree/pendingImport";
import { importLogicalFiles } from "../importLogicalFiles";
import { createImportProgress } from "../importProgress";

function progressFor(names: string[]) {
  const plan = planPendingImport("/", names, 1);
  let pending = plan.entries;
  let writes: ActiveImportWrite[] = [];
  const publish = vi.fn();
  const resolve = vi.fn((path: string) => {
    pending = dropResolvedPending(pending, path, 1);
  });
  const progress = createImportProgress(plan.filePaths, 1, {
    updateWrites: (update) => {
      writes = update(writes);
    },
    resolve,
    publish,
  });
  return {
    ...progress,
    publish,
    resolve,
    pending: () => pending.map((entry) => entry.path),
    active: () => writes.map((write) => write.path),
  };
}

it.each([
  ["a?.txt", "a*.txt"],
  ["a_.txt", "a_.txt"],
])("keeps the slower row when %s and %s finish in reverse order", (first, second) => {
  const { callbacks, active, pending, publish } = progressFor([first, second]);
  callbacks.onImportStart("/a_.txt", first, 0);
  callbacks.onImportStart("/a_.txt", second, 1);
  callbacks.onImported("/a_.txt", second, 1);
  expect(pending()).toEqual(["/a__2.txt"]);
  expect(active()).toEqual(["/a__2.txt"]);
  expect(publish).toHaveBeenCalledWith(["/a_.txt"], [], []);
  callbacks.onImported("/a__2.txt", first, 0);
  expect(pending()).toEqual([]);
  expect(active()).toEqual([]);
});

it("publishes only committed paths when stopped before the next paint", async () => {
  const names = Array.from({ length: 300 }, (_, i) => String(i));
  const { callbacks, flush, publish } = progressFor(names);
  const abort = new AbortController();
  const result = await importLogicalFiles(
    names.map((name) => ({ name, relativePath: name })),
    {
      ...callbacks,
      vaultId: "v",
      parentPath: "/",
      signal: abort.signal,
      ensureFolder: () => "/",
      readContent: () => Promise.resolve(""),
      importFile: (_vault, _parent, name) => {
        if (name === "9") abort.abort();
        return "/" + name;
      },
    },
  ).finally(flush);
  expect(result.importedPaths).toHaveLength(10);
  expect(publish).toHaveBeenCalledExactlyOnceWith(
    result.importedPaths,
    result.importedPaths.map((path) => ({ path, planned: path })),
    [],
  );
  flush();
  expect(publish).toHaveBeenCalledTimes(1);
});

it("publishes a large batch once per paint and drains the tail independently", async () => {
  const names = Array.from({ length: 300 }, (_, i) => String(i));
  const { callbacks, flush, publish } = progressFor(names);
  for (const [index, name] of names.entries()) callbacks.onImported("/" + name, name, index);
  await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
  expect(publish.mock.calls[0]?.[0]).toHaveLength(300);
  flush();
  expect(publish).toHaveBeenCalledTimes(1);
});

it("a queued paint after stop cannot complete a replacement session", async () => {
  const names = Array.from({ length: 201 }, (_, i) => String(i));
  const original = planPendingImport("/", names, 1);
  let pending = original.entries;
  const created: string[] = [];
  const progress = createImportProgress(original.filePaths, 1, {
    updateWrites: () => undefined,
    resolve: () => {
      throw new Error("unexpected single-row update");
    },
    publish: (paths, landed, dropped) => {
      created.push(...paths);
      pending = applyImportFrame(pending, 1, landed, dropped);
    },
  });
  progress.callbacks.onImported("/0_2", "0", 0);
  progress.callbacks.onImportDropped("/1", "1", 1);
  const replacement = planPendingImport("/", names, 2).entries;
  pending = replacement;
  await vi.waitFor(() => expect(created).toEqual(["/0_2"]));
  expect(pending).toBe(replacement);
  expect(pending[0]?.landed).toBeUndefined();
});

it("batches divergent paths in a large import without single-row updates", async () => {
  const names = Array.from({ length: 205 }, (_, i) => `photos/f${i}.jpg`);
  const plan = planPendingImport("/", names, 1);
  let pending = plan.entries;
  const resolve = vi.fn();
  const publish = vi.fn((_paths, landed, dropped) => {
    pending = applyImportFrame(pending, 1, landed, dropped);
  });
  const progress = createImportProgress(plan.filePaths, 1, {
    updateWrites: () => undefined,
    resolve,
    publish,
  });

  for (const [index, name] of names.entries()) {
    progress.callbacks.onImported(`/photos_2/f${index}_2.jpg`, name, index);
  }
  await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(1));

  expect(resolve).not.toHaveBeenCalled();
  expect(unresolvedPathsForImports(pending).size).toBe(0);
  expect(pending.some((entry) => entry.path === "/photos")).toBe(false);
  expect(pending.map((entry) => entry.path)).toEqual(names.map((_, i) => `/photos_2/f${i}_2.jpg`));
  expect(pending.every((entry) => entry.landed === true)).toBe(true);
});

it("batches drops and retries in a large import, including when a retry takes a sibling's planned path", async () => {
  const names = Array.from({ length: 201 }, (_, i) => `f${i}.txt`);
  const plan = planPendingImport("/", names, 1);
  let pending = plan.entries;
  const resolve = vi.fn();
  const progress = createImportProgress(plan.filePaths, 1, {
    updateWrites: () => undefined,
    resolve,
    publish: (_paths, landed, dropped) => {
      pending = applyImportFrame(pending, 1, landed, dropped);
    },
  });

  // Pass 1: file 0 drops; file 1 has not landed yet.
  progress.callbacks.onImportDropped("/f0.txt", "f0.txt", 0);
  progress.flush();
  expect(pending.some((entry) => entry.path === "/f0.txt")).toBe(false);

  // Pass 2: file 0 succeeds and takes sibling 1's planned name; sibling 1 then lands at /f1_2.txt.
  progress.callbacks.onImported("/f1.txt", "f0.txt", 0);
  progress.callbacks.onImported("/f1_2.txt", "f1.txt", 1);
  progress.flush();

  expect(resolve).not.toHaveBeenCalled();
  const landedPaths = pending.filter((entry) => entry.landed).map((entry) => entry.path);
  expect(landedPaths).toEqual(["/f1.txt", "/f1_2.txt"]);
});

it("does not drop a landed row when a displaced sibling later fails", () => {
  const names = Array.from({ length: 201 }, (_, i) => `f${i}.txt`);
  const plan = planPendingImport("/", names, 1);
  let pending = plan.entries;
  const progress = createImportProgress(plan.filePaths, 1, {
    updateWrites: () => undefined,
    resolve: () => {
      throw new Error("unexpected single-row update");
    },
    publish: (_paths, landed, dropped) => {
      pending = applyImportFrame(pending, 1, landed, dropped);
    },
  });

  // File 0 drops, retries into sibling 1's planned path, and sibling 1 then fails.
  progress.callbacks.onImportDropped("/f0.txt", "f0.txt", 0);
  progress.flush();
  progress.callbacks.onImported("/f1.txt", "f0.txt", 0);
  progress.callbacks.onImportDropped("/f1.txt", "f1.txt", 1);
  progress.flush();

  const landedPaths = pending.filter((entry) => entry.landed).map((entry) => entry.path);
  expect(landedPaths).toEqual(["/f1.txt"]);
});
