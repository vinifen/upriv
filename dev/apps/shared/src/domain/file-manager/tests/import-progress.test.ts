import { expect, it, vi } from "vitest";
import {
  dropResolvedPending,
  markLandedImports,
  planPendingImport,
  type ActiveImportWrite,
} from "../../file-tree/pendingImport";
import { importLogicalFiles } from "../importLogicalFiles";
import { createImportProgress } from "../importProgress";

function progressFor(names: string[]) {
  const plan = planPendingImport("/", names, 1);
  let pending = plan.entries;
  let writes: ActiveImportWrite[] = [];
  const publish = vi.fn();
  const progress = createImportProgress(plan.filePaths, 1, {
    updateWrites: (update) => {
      writes = update(writes);
    },
    resolve: (path) => {
      pending = dropResolvedPending(pending, path, 1);
    },
    publish,
  });
  return {
    ...progress,
    publish,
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
  expect(publish).toHaveBeenCalledWith(["/a_.txt"], []);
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
  expect(publish).toHaveBeenCalledExactlyOnceWith(result.importedPaths, result.importedPaths);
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
    publish: (paths, landed) => {
      created.push(...paths);
      pending = markLandedImports(pending, 1, landed);
    },
  });
  progress.callbacks.onImported("/0", "0", 0);
  const replacement = planPendingImport("/", names, 2).entries;
  pending = replacement;
  await vi.waitFor(() => expect(created).toEqual(["/0"]));
  expect(pending).toBe(replacement);
  expect(pending[0]?.landed).toBeUndefined();
});
