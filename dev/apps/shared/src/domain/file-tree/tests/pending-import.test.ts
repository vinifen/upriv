import { describe, expect, it } from "vitest";
import { findNode } from "../treeUtils";
import type { FileTreeNode } from "../types";
import {
  IMPORT_EXPLORER_SKELETON_ROWS,
  IMPORT_WALK_SLOT_COUNT,
  attachImportedPath,
  dropResolvedPending,
  dropSessionPending,
  isImportWalkPlaceholderPath,
  mergePendingIntoTree,
  pendingEntriesForExplorer,
  pendingEntriesFromRelativePaths,
  planPendingImport,
  replaceSessionPending,
  walkPlaceholderEntries,
  upsertActiveImportWrite,
  dropActiveImportWritesForSession,
  dropActiveImportWritePath,
  dropActiveImportWritesUnder,
  dropPendingUnder,
  activeImportWriteForPath,
  applyImportFrame,
  unresolvedPathsForImports,
} from "../pendingImport";

const emptyRoot: FileTreeNode = { name: "", type: "folder", children: [] };

describe("applyImportFrame", () => {
  it("keeps completion with its session when two batches share a path", () => {
    const first = pendingEntriesFromRelativePaths("/", ["a.txt"], 1);
    const second = pendingEntriesFromRelativePaths("/", ["a.txt"], 2);
    const frame = [{ path: "/a.txt", planned: "/a.txt" }];
    const next = applyImportFrame([...first, ...second], 1, frame);
    expect(next[1]).toBe(second[0]);
    expect(unresolvedPathsForImports(next)).toEqual(new Set(["/a.txt"]));
    expect(unresolvedPathsForImports(dropSessionPending(next, 2)).size).toBe(0);
    expect(dropSessionPending(next, 1)).toEqual(second);
    expect(applyImportFrame(next, 1, frame)).toBe(next);
    expect(first[0]?.landed).toBeUndefined();
  });

  it("ignores a delayed frame after cancellation even when the same file is queued again", () => {
    const empty = dropSessionPending(pendingEntriesFromRelativePaths("/", ["a.txt"], 1), 1);
    const frame = [
      { path: "/a_2.txt", planned: "/a.txt" },
      { path: "/retry.txt", planned: null },
    ];
    expect(applyImportFrame(empty, 1, frame, ["/a.txt"])).toBe(empty);
    const retry = pendingEntriesFromRelativePaths("/", ["a.txt"], 2);
    expect(applyImportFrame(retry, 1, frame, ["/a.txt"])).toBe(retry);
    expect(unresolvedPathsForImports(retry).has("/a.txt")).toBe(true);
  });

  it("renames a diverged file in place and prunes emptied folders of its session", () => {
    const first = pendingEntriesFromRelativePaths("/", ["photos/a.jpg", "photos/b.jpg"], 1);
    const other = pendingEntriesFromRelativePaths("/", ["photos/a.jpg"], 2);
    const partial = applyImportFrame([...first, ...other], 1, [
      { path: "/photos_2/a_2.jpg", planned: "/photos/a.jpg" },
    ]);
    expect(partial.some((entry) => entry.sessionId === 1 && entry.path === "/photos")).toBe(true);
    expect(unresolvedPathsForImports(partial)).toEqual(
      new Set(["/photos", "/photos/b.jpg", "/photos/a.jpg"]),
    );

    const finished = applyImportFrame(partial, 1, [
      { path: "/photos_2/b_2.jpg", planned: "/photos/b.jpg" },
    ]);
    expect(finished.some((entry) => entry.sessionId === 1 && entry.path === "/photos")).toBe(false);
    expect(finished.filter((entry) => entry.sessionId === 2)).toEqual(other);
    expect(
      finished.filter((entry) => entry.sessionId === 1).map((entry) => [entry.path, entry.landed]),
    ).toEqual([
      ["/photos_2/a_2.jpg", true],
      ["/photos_2/b_2.jpg", true],
    ]);
  });

  it("drops batched entries and appends retried completions for an active session", () => {
    const pending = pendingEntriesFromRelativePaths("/", ["dir/a.txt", "dir/b.txt"], 1);
    const next = applyImportFrame(
      pending,
      1,
      [{ path: "/recovered.txt", planned: null }],
      ["/dir/a.txt", "/dir/b.txt"],
    );
    expect(next).toEqual([{ path: "/recovered.txt", type: "file", sessionId: 1, landed: true }]);
    expect(unresolvedPathsForImports(next).size).toBe(0);
  });
});

describe("pendingEntriesFromRelativePaths", () => {
  it("builds folder and file paths under the drop parent", () => {
    const pending = pendingEntriesFromRelativePaths("/", ["other/a.png", "other/b.txt"], 1);
    expect(pending).toEqual([
      { path: "/other", type: "folder", sessionId: 1 },
      { path: "/other/a.png", type: "file", sessionId: 1 },
      { path: "/other/b.txt", type: "file", sessionId: 1 },
    ]);
    expect(planPendingImport("/", ["other/a.png"], 1).filePaths[0]).toBe("/other/a.png");
  });

  it("plans a unique file name and does not mark an existing file pending", () => {
    const live: FileTreeNode = {
      name: "",
      type: "folder",
      children: [{ name: "notes.txt", type: "file" }],
    };
    const pending = pendingEntriesFromRelativePaths("/", ["notes.txt", "notes.txt"], 1, live);
    expect(pending.map((entry) => entry.path)).toEqual(["/notes_2.txt", "/notes_3.txt"]);
    expect(pending.some((entry) => entry.path === "/notes.txt")).toBe(false);
  });
});

describe("mergePendingIntoTree", () => {
  it("inserts missing skeleton nodes without dropping live files", () => {
    const live: FileTreeNode = {
      name: "",
      type: "folder",
      children: [{ name: "notes.md", type: "file" }],
    };
    const merged = mergePendingIntoTree(
      live,
      pendingEntriesFromRelativePaths("/", ["pack/doc.pdf"], 1),
    );
    expect(merged.children?.map((child) => child.name)).toEqual(["notes.md", "pack"]);
    expect(merged.children?.[1]?.children?.map((child) => child.name)).toEqual(["doc.pdf"]);
  });

  it("gives back the same tree when every entry is there, or sits in a folder not listed yet", () => {
    const tree: FileTreeNode = {
      name: "",
      type: "folder",
      children: [
        { name: "docs", type: "folder" },
        { name: "a.txt", type: "file" },
      ],
    };
    expect(
      mergePendingIntoTree(tree, [
        { path: "/a.txt", type: "file" },
        { path: "/docs/b.txt", type: "file" },
        { path: "/a.txt/c.txt", type: "file" },
      ]),
    ).toBe(tree);
    expect(tree.children).toHaveLength(2);
  });

  it("adds thousands of folders in one copy", () => {
    const relative = Array.from({ length: 5_000 }, (_, index) => `lib/p${index}/a.txt`);
    const pending = pendingEntriesFromRelativePaths("/", relative, 1);
    const started = Date.now();
    const tree = mergePendingIntoTree(emptyRoot, pending);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(findNode(tree, "/lib")?.children).toHaveLength(5_000);
    expect(emptyRoot.children).toEqual([]);
  });

  it("attaches an imported file so the skeleton can drop away", () => {
    const withFile = attachImportedPath(emptyRoot, "/readme.txt");
    expect(withFile.children).toEqual([{ name: "readme.txt", type: "file" }]);
  });
});

describe("walk placeholders", () => {
  it("lists a few unnamed slots under the drop folder", () => {
    const slots = walkPlaceholderEntries("/inbox", 7);
    expect(slots).toHaveLength(IMPORT_WALK_SLOT_COUNT);
    expect(slots.every((slot) => isImportWalkPlaceholderPath(slot.path))).toBe(true);
    expect(slots[0]?.path).toBe("/inbox/.upriv-import-walk-7-0");
  });
});

describe("dropResolvedPending", () => {
  it("removes the imported file and keeps the folder while a sibling is still pending", () => {
    const pending = pendingEntriesFromRelativePaths("/", ["other/a.png", "other/b.txt"], 1);
    const next = dropResolvedPending(pending, "/other/a.png", 1);
    expect(next).toEqual([
      { path: "/other", type: "folder", sessionId: 1 },
      { path: "/other/b.txt", type: "file", sessionId: 1 },
    ]);
    expect(dropResolvedPending(next, "/other/b.txt", 1)).toEqual([]);
  });

  it("leaves another session's skeletons in place", () => {
    const first = pendingEntriesFromRelativePaths("/", ["a.zip"], 1);
    const second = pendingEntriesFromRelativePaths("/", ["b.txt"], 2);
    const next = dropResolvedPending([...first, ...second], "/a.zip", 1);
    expect(next).toEqual([{ path: "/b.txt", type: "file", sessionId: 2 }]);
  });
});

describe("replaceSessionPending", () => {
  it("swaps one session without clearing another", () => {
    const walks = walkPlaceholderEntries("/", 1);
    const named = pendingEntriesFromRelativePaths("/", ["pack.zip"], 1);
    const other = pendingEntriesFromRelativePaths("/", ["notes.md"], 2);
    const next = replaceSessionPending([...walks, ...other], 1, named);
    expect(next.some((entry) => isImportWalkPlaceholderPath(entry.path))).toBe(false);
    expect(next.map((entry) => entry.path).sort()).toEqual(["/notes.md", "/pack.zip"]);
  });

  it("dropSessionPending removes only that batch", () => {
    const a = pendingEntriesFromRelativePaths("/", ["a.zip"], 1);
    const b = pendingEntriesFromRelativePaths("/", ["b.txt"], 2);
    expect(dropSessionPending([...a, ...b], 1)).toEqual(b);
  });
});

describe("a deleted item", () => {
  it("takes the pending entries and active writes at or under it, and keeps siblings", () => {
    const pending = pendingEntriesFromRelativePaths("/", ["docs/a.txt", "docs/sub/b.txt"], 1);
    const kept = pendingEntriesFromRelativePaths("/", ["docs-old/c.txt"], 1);
    expect(dropPendingUnder([...pending, ...kept], "/docs")).toEqual(kept);
    const writes = [
      { sessionId: 1, path: "/docs/sub/b.txt", startedAt: 1 },
      { sessionId: 2, path: "/docs-old/c.txt", startedAt: 2 },
    ];
    expect(dropActiveImportWritesUnder(writes, "/docs").map((write) => write.path)).toEqual([
      "/docs-old/c.txt",
    ]);
  });
});

describe("active import writes", () => {
  it("keeps every file a session is writing and looks up by path", () => {
    const first = upsertActiveImportWrite([], {
      sessionId: 1,
      path: "/a.zip",
      startedAt: 10,
    });
    const queuedSibling = upsertActiveImportWrite(first, {
      sessionId: 1,
      path: "/b.txt",
      startedAt: 20,
    });
    expect(activeImportWriteForPath(queuedSibling, "/a.zip")?.startedAt).toBe(10);
    expect(activeImportWriteForPath(queuedSibling, "/b.txt")?.startedAt).toBe(20);

    const overlapping = upsertActiveImportWrite(queuedSibling, {
      sessionId: 2,
      path: "/c.md",
      startedAt: 30,
    });
    expect(activeImportWriteForPath(overlapping, "/b.txt")?.sessionId).toBe(1);
    expect(activeImportWriteForPath(overlapping, "/c.md")?.sessionId).toBe(2);
    expect(dropActiveImportWritesForSession(overlapping, 1).map((write) => write.path)).toEqual([
      "/c.md",
    ]);
    expect(dropActiveImportWritePath(overlapping, "/b.txt", 1).map((write) => write.path)).toEqual([
      "/a.zip",
      "/c.md",
    ]);
    expect(dropActiveImportWritePath(overlapping, "/b.txt", 2).map((write) => write.path)).toEqual([
      "/a.zip",
      "/b.txt",
      "/c.md",
    ]);
  });

  it("draws every queued file until the explorer skeleton limit", () => {
    const pending = pendingEntriesFromRelativePaths("/", ["a.txt", "b.txt"], 1);
    expect(pendingEntriesForExplorer(pending, new Set()).map((entry) => entry.path)).toEqual([
      "/a.txt",
      "/b.txt",
    ]);
  });

  it("draws the first queued files before any of them start writing", () => {
    const relative = Array.from({ length: 201 }, (_, index) => `photos/f${index}.txt`);
    const pending = pendingEntriesFromRelativePaths("/", relative, 1);
    const idle = pendingEntriesForExplorer(pending, new Set());
    expect(idle.filter((entry) => entry.type === "folder").map((entry) => entry.path)).toEqual([
      "/photos",
    ]);
    const idleFiles = idle.filter((entry) => entry.type === "file").map((entry) => entry.path);
    expect(idleFiles).toHaveLength(IMPORT_EXPLORER_SKELETON_ROWS + 1);
    expect(idleFiles[0]).toBe("/photos/f0.txt");
    expect(idleFiles[IMPORT_EXPLORER_SKELETON_ROWS - 1]).toBe(
      `/photos/f${IMPORT_EXPLORER_SKELETON_ROWS - 1}.txt`,
    );
    expect(idleFiles[idleFiles.length - 1]).toBe("/photos/.upriv-import-queue");
    expect(idleFiles).not.toContain("/photos/f200.txt");

    const shown = pendingEntriesForExplorer(pending, new Set(["/photos/f200.txt"]));
    const shownFiles = shown.filter((entry) => entry.type === "file").map((entry) => entry.path);
    expect(shownFiles).toContain("/photos/f0.txt");
    expect(shownFiles).toContain("/photos/f200.txt");
    expect(shownFiles).not.toContain("/photos/.upriv-import-queue");
  });

  it("draws folders up to the limit, and stands one row in for the rest", () => {
    const relative = Array.from({ length: 250 }, (_, index) => `lib/p${index}/src/a.txt`);
    const pending = pendingEntriesFromRelativePaths("/", relative, 1);
    const shown = pendingEntriesForExplorer(pending, new Set(["/lib/p240/src/a.txt"]));
    const folders = shown.filter((entry) => entry.type === "folder");
    expect(folders).toHaveLength(IMPORT_EXPLORER_SKELETON_ROWS);
    const paths = shown.map((entry) => entry.path);
    expect(paths).toContain("/lib/.upriv-import-queue");
    expect(paths).toContain("/lib/p240/src/a.txt");
    expect(paths).not.toContain("/lib/p249");

    const tree = mergePendingIntoTree(emptyRoot, shown);
    expect(findNode(tree, "/lib/p240/src/a.txt")?.type).toBe("file");
    expect(findNode(tree, "/lib/p240/src")?.type).toBe("folder");
  });
});

it("prunes resolved ancestors only in the active import", () => {
  const first = pendingEntriesFromRelativePaths("/", ["a/b/c/new.txt", "a/b2/keep.txt"], 1);
  const other = pendingEntriesFromRelativePaths("/", ["a/b/c/new.txt"], 2);
  const remaining = dropResolvedPending([...first, ...other], "/a/b/c/new.txt", 1);
  expect(remaining).toEqual([
    ...pendingEntriesFromRelativePaths("/", ["a/b2/keep.txt"], 1),
    ...other,
  ]);
  expect(dropResolvedPending(remaining, "/a/b2/keep.txt", 1)).toEqual(other);
});
