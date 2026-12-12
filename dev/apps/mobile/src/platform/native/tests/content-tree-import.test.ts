import { describe, expect, it } from "vitest";
import {
  JOB_ERROR_CODES,
  RpcError,
  VAULT_ERROR_CODES,
  emptyImportList,
  portableName,
  type CreateVaultInput,
  type VaultListItem,
} from "@upriv/shared";
import {
  contentTreeFromFolderPick,
  contentTreeFromPickedFile,
  createContentTreeRegistry,
  importContentTree,
  relativeUnderPickedFolder,
  type ContentTreeImportIo,
} from "../contentTreePlan";

describe("relativeUnderPickedFolder", () => {
  it("strips the picked folder and keeps children", () => {
    expect(relativeUnderPickedFolder("Photos/trip/a.txt", "Photos")).toBe("trip/a.txt");
    expect(relativeUnderPickedFolder("Photos/empty", "Photos")).toBe("empty");
  });

  it("rejects a path that is not inside the picked folder", () => {
    expect(relativeUnderPickedFolder("Other/a.txt", "Photos")).toBeNull();
    expect(relativeUnderPickedFolder("Photos/../secret.txt", "Photos")).toBeNull();
    expect(relativeUnderPickedFolder("Photos", "Photos")).toBeNull();
  });
});

describe("contentTreeFromFolderPick", () => {
  it("places the folder's children in the vault's top folder", () => {
    const tree = contentTreeFromFolderPick({
      folderName: "Photos",
      releaseSafTree: "content://tree/photos",
      directories: ["Photos/empty", "Photos/trip"],
      files: [
        { relativePath: "Photos/trip/a.txt", uri: "content://doc/a", size: 5 },
        { relativePath: "Photos/note.txt", uri: "content://doc/note", size: 0 },
      ],
    });
    expect(tree.directoryUri).toBe("content://tree/photos");
    expect(tree.directories).toEqual(["empty", "trip"]);
    expect(tree.files).toEqual([
      { relativePath: "trip/a.txt", uri: "content://doc/a", size: 5 },
      { relativePath: "note.txt", uri: "content://doc/note", size: 0 },
    ]);
  });

  it("skips what every import leaves out, at any depth", () => {
    const tree = contentTreeFromFolderPick({
      folderName: "Notes",
      releaseSafTree: "content://tree/notes",
      directories: ["Notes/.upriv-meta", "Notes/docs"],
      files: [
        { relativePath: "Notes/.upriv-meta/config.toml", uri: "content://doc/config", size: 0 },
        {
          relativePath: "Notes/docs/.upriv-meta/README.md",
          uri: "content://doc/readme",
          size: 0,
        },
        { relativePath: "Notes/docs/.upriv-plain-id", uri: "content://doc/marker", size: 0 },
        { relativePath: "Notes/docs/a.txt", uri: "content://doc/a", size: 0 },
      ],
    });
    expect(tree.directories).toEqual(["docs"]);
    expect(tree.files).toEqual([{ relativePath: "docs/a.txt", uri: "content://doc/a", size: 0 }]);
  });

  it("keeps every name as the picker gave it, for core to make portable", () => {
    const tree = contentTreeFromFolderPick({
      folderName: "Photos ",
      releaseSafTree: "content://tree/photos",
      directories: ["Photos /a:b"],
      files: [
        { relativePath: "Photos /a:b/c?.txt", uri: "content://doc/c", size: 0 },
        { relativePath: "Photos /upriv-seed.txt", uri: "content://doc/seed", size: 0 },
      ],
    });
    expect(tree.directories).toEqual(["a:b"]);
    expect(tree.files.map((file) => file.relativePath)).toEqual(["a:b/c?.txt", "upriv-seed.txt"]);
  });

  it("rejects an entry outside the picked folder", () => {
    expect(() =>
      contentTreeFromFolderPick({
        folderName: "Photos",
        releaseSafTree: "content://tree/photos",
        files: [{ relativePath: "Other/a.txt", uri: "content://doc/a", size: 0 }],
      }),
    ).toThrow(/outside the chosen folder/);
  });
});

describe("contentTreeFromPickedFile", () => {
  it("keeps one document in the vault's top folder, with its size", () => {
    const tree = contentTreeFromPickedFile({
      path: "/data/user/0/app/cache/DocumentPicker/note.pdf",
      uri: "file:///data/user/0/app/cache/DocumentPicker/note.pdf",
      fileName: "note.pdf",
      size: 2048,
    });
    expect(tree.directoryUri).toBe("/data/user/0/app/cache/DocumentPicker/note.pdf");
    expect(tree.directories).toEqual([]);
    expect(tree.files).toEqual([
      {
        relativePath: "note.pdf",
        uri: "file:///data/user/0/app/cache/DocumentPicker/note.pdf",
        size: 2048,
      },
    ]);
  });

  it("keeps the name as picked, Upriv's own included, for core to number", () => {
    const tree = contentTreeFromPickedFile({
      path: "/data/user/0/app/cache/DocumentPicker/seed.txt",
      uri: "file:///cache/seed.txt",
      fileName: "upriv-seed.txt",
      size: 0,
    });
    expect(tree.files.map((file) => file.relativePath)).toEqual(["upriv-seed.txt"]);
  });

  it("rejects an empty picker uri", () => {
    expect(() =>
      contentTreeFromPickedFile({
        path: "/tmp/note.pdf",
        uri: "  ",
        fileName: "note.pdf",
        size: 0,
      }),
    ).toThrow(/unavailable/);
  });
});

describe("importContentTree", () => {
  const JOB = "job-import";
  const input = {
    password: "secret",
    kdf: { memoryMib: 256, passes: 8 },
    settings: { vault: { id: "notes" } },
  } as unknown as CreateVaultInput;
  const tree = contentTreeFromFolderPick({
    folderName: "Photos",
    releaseSafTree: "content://tree/photos",
    directories: ["Photos/empty"],
    files: [{ relativePath: "Photos/a.txt", uri: "content://doc/a", size: 5 }],
  });
  const unreadable = () =>
    new RpcError(VAULT_ERROR_CODES.IMPORT_SOURCE_UNREADABLE, "could not read");

  /** `name` in the vault's folder `parent`, without the leading `/`, as the steps name it. */
  const at = (parent: string, name: string) =>
    parent === "/" ? name : `${parent.slice(1)}/${name}`;

  function io(steps: string[], failAt?: string): ContentTreeImportIo {
    const created = { id: "notes" } as VaultListItem;
    const run = async (name: string) => {
      steps.push(name);
      if (failAt === name) throw new Error(name);
    };
    return {
      importRoom: async () => null,
      createVault: async (createInput, job) => {
        expect(createInput.importPackage).toBeUndefined();
        // One job covers the create and every file, so one Stop ends them all.
        expect(job).toBe(JOB);
        await run("create");
        return created;
      },
      openSession: () => run("open"),
      // Core makes the name portable and answers the folder's path.
      addDirectory: async (_id, parent, name) => {
        const path = at(parent, portableName(name));
        steps.push(`dir:${path}`);
        return `/${path}`;
      },
      addFile: async (_id, parent, name, uri, job) => {
        expect(job).toBe(JOB);
        steps.push(`file:${at(parent, name)}:${uri}`);
        if (failAt === "file") throw new Error("file");
        return `/${at(parent, portableName(name))}`;
      },
      folderAnswers: async () => true,
      filling: () => undefined,
      close: (_id, end) => run(`close:${end}`),
      abort: () => run("abort"),
    };
  }

  it("marks the new vault as filling from its create until the import ends", async () => {
    const steps: string[] = [];
    const marks = (base: ContentTreeImportIo): ContentTreeImportIo => ({
      ...base,
      filling: (id, on) => steps.push(`${on ? "filling" : "filled"}:${id}`),
    });
    await importContentTree(input, tree, marks(io(steps)), JOB);
    expect(steps).toEqual([
      "create",
      "filling:notes",
      "open",
      "dir:empty",
      "file:a.txt:content://doc/a",
      "close:whole",
      "filled:notes",
    ]);

    // A failure with no file in deletes the vault, and the mark goes too.
    steps.length = 0;
    await expect(importContentTree(input, tree, marks(io(steps, "open")), JOB)).rejects.toThrow(
      "open",
    );
    expect(steps).toEqual(["create", "filling:notes", "open", "abort", "filled:notes"]);
  });

  it("creates, streams, and closes without opening a file manager", async () => {
    const steps: string[] = [];
    const created = await importContentTree(input, tree, io(steps), JOB);
    expect(created).toEqual({
      vault: { id: "notes" },
      leftOut: 0,
      renamed: 0,
      unreadable: emptyImportList(),
      notReached: 0,
      stopped: false,
      removed: false,
    });
    expect(steps).toEqual([
      "create",
      "open",
      "dir:empty",
      "file:a.txt:content://doc/a",
      "close:whole",
    ]);
  });

  it("makes each folder in core once, files under the path it answers, and counts names made portable", async () => {
    const steps: string[] = [];
    const named = contentTreeFromFolderPick({
      folderName: "Photos",
      releaseSafTree: "content://tree/photos",
      directories: ["Photos/x:y"],
      files: [
        { relativePath: "Photos/x:y/a?.txt", uri: "content://doc/a", size: 1 },
        { relativePath: "Photos/x:y/sub/b.txt", uri: "content://doc/b", size: 1 },
        { relativePath: "Photos/x:y/sub/c.txt", uri: "content://doc/c", size: 1 },
      ],
    });
    const created = await importContentTree(input, named, io(steps), JOB);
    expect(steps).toEqual([
      "create",
      "open",
      "dir:x_y",
      "file:x_y/a?.txt:content://doc/a",
      "dir:x_y/sub",
      "file:x_y/sub/b.txt:content://doc/b",
      "file:x_y/sub/c.txt:content://doc/c",
      "close:whole",
    ]);
    // The folder `x:y` and the file `a?.txt`.
    expect(created.renamed).toBe(2);
  });

  const twoFiles = contentTreeFromFolderPick({
    folderName: "Photos",
    releaseSafTree: "content://tree/photos",
    files: [
      { relativePath: "Photos/a.txt", uri: "content://doc/a", size: 1 },
      { relativePath: "Photos/b.txt", uri: "content://doc/b", size: 1 },
    ],
  });

  /** Every document added fails at `failing` with `error`. */
  function failingAt(
    steps: string[],
    failing: string,
    error: () => unknown,
    base = io(steps),
  ): ContentTreeImportIo {
    return {
      ...base,
      addFile: async (_id, parent, name) => {
        const path = at(parent, name);
        steps.push(`file:${path}`);
        if (path === failing) throw error();
        return `/${path}`;
      },
    };
  }

  const stop = () => new RpcError(JOB_ERROR_CODES.STOPPED, "stopped");

  it("keeps the files that got in when the person stops it, and counts the ones it kept out", async () => {
    const steps: string[] = [];
    const created = await importContentTree(input, twoFiles, failingAt(steps, "b.txt", stop), JOB);
    expect(created).toEqual({
      vault: { id: "notes" },
      leftOut: 0,
      renamed: 0,
      unreadable: emptyImportList(),
      notReached: 1,
      stopped: true,
      removed: false,
    });
    expect(steps).toEqual(["create", "open", "file:a.txt", "file:b.txt", "close:stopped"]);
  });

  it("deletes the new vault when the stop comes before any file got in", async () => {
    const steps: string[] = [];
    const created = await importContentTree(input, twoFiles, failingAt(steps, "a.txt", stop), JOB);
    expect(created).toEqual({
      vault: null,
      leftOut: 0,
      renamed: 0,
      unreadable: emptyImportList(),
      notReached: 2,
      stopped: true,
      removed: true,
    });
    expect(steps).toEqual(["create", "open", "file:a.txt", "abort"]);
  });

  it("names a file the copy had already failed to read when the stop comes before any file got in", async () => {
    const steps: string[] = [];
    const ioFor = failingAt(steps, "a.txt", unreadable);
    const mixed: ContentTreeImportIo = {
      ...ioFor,
      addFile: async (id, parent, name, uri, jobId) => {
        if (name === "a.txt") {
          steps.push(`file:${name}`);
          throw unreadable();
        }
        if (name === "b.txt") {
          steps.push(`file:${name}`);
          throw stop();
        }
        return ioFor.addFile(id, parent, name, uri, jobId);
      },
    };
    const created = await importContentTree(input, twoFiles, mixed, JOB);
    expect(created.removed).toBe(true);
    expect(created.vault).toBeNull();
    expect(created.unreadable).toEqual({
      count: 1,
      items: [{ path: "Photos/a.txt", reason: "unreadable" }],
      whole: false,
    });
    expect(created.notReached).toBe(1);
    expect(steps).toEqual(["create", "open", "file:a.txt", "file:b.txt", "abort"]);
  });

  it("never deletes a stopped import whose close fails", async () => {
    const steps: string[] = [];
    const failingClose: ContentTreeImportIo = {
      ...failingAt(steps, "b.txt", stop),
      close: async () => {
        steps.push("close:stopped");
        throw new Error("disk full");
      },
    };
    await expect(importContentTree(input, twoFiles, failingClose, JOB)).rejects.toThrow(
      "disk full",
    );
    expect(steps).not.toContain("abort");
  });

  it("keeps the files that got in when a later file fails, as Import not finished", async () => {
    const steps: string[] = [];
    const vaultFails = () => new Error("disk full");
    await expect(
      importContentTree(input, twoFiles, failingAt(steps, "b.txt", vaultFails), JOB),
    ).rejects.toThrow("disk full");
    expect(steps).toEqual(["create", "open", "file:a.txt", "file:b.txt", "close:failed"]);
  });

  it("closes as failed when its own seal fails, and never deletes the vault", async () => {
    const steps: string[] = [];
    const sealFails: ContentTreeImportIo = {
      ...io(steps),
      close: async (_id, end) => {
        steps.push(`close:${end}`);
        if (end === "whole") throw new Error("seal failed");
      },
    };
    await expect(importContentTree(input, tree, sealFails, JOB)).rejects.toThrow("seal failed");
    expect(steps).toEqual([
      "create",
      "open",
      "dir:empty",
      "file:a.txt:content://doc/a",
      "close:whole",
      "close:failed",
    ]);
  });

  it("sends the welcome note unless the picked root already has a README", async () => {
    const welcome = { readme: "# Hi\n", workspace: "{}\n" };
    const sent: (typeof welcome | undefined)[] = [];
    const capture = (base: ContentTreeImportIo): ContentTreeImportIo => ({
      ...base,
      createVault: async (createInput) => {
        sent.push(createInput.welcome);
        return { id: "notes" } as VaultListItem;
      },
    });
    await importContentTree({ ...input, welcome }, tree, capture(io([])), JOB);
    const withReadme = contentTreeFromFolderPick({
      folderName: "Photos",
      releaseSafTree: "content://tree/photos",
      files: [{ relativePath: "Photos/Readme.md", uri: "content://doc/r", size: 0 }],
    });
    await importContentTree({ ...input, welcome }, withReadme, capture(io([])), JOB);
    const withReadmeDir = contentTreeFromFolderPick({
      folderName: "Photos",
      releaseSafTree: "content://tree/photos",
      directories: ["Photos/README.md"],
      files: [{ relativePath: "Photos/note.txt", uri: "content://doc/n", size: 0 }],
    });
    await importContentTree({ ...input, welcome }, withReadmeDir, capture(io([])), JOB);
    expect(sent).toEqual([welcome, undefined, undefined]);
  });

  it("deletes the new vault when a file fails before any got in", async () => {
    const steps: string[] = [];
    await expect(importContentTree(input, tree, io(steps, "file"), JOB)).rejects.toThrow("file");
    expect(steps).toEqual(["create", "open", "dir:empty", "file:a.txt:content://doc/a", "abort"]);
  });

  it("leaves out a document it cannot read, tries it once more, and names it", async () => {
    const steps: string[] = [];
    const created = await importContentTree(
      input,
      twoFiles,
      failingAt(steps, "a.txt", unreadable),
      JOB,
    );
    expect(created.unreadable).toEqual({
      count: 1,
      items: [{ path: "Photos/a.txt", reason: "unreadable" }],
      whole: false,
    });
    expect(steps).toEqual([
      "create",
      "open",
      "file:a.txt",
      "file:b.txt",
      "file:a.txt",
      "close:whole",
    ]);
  });

  it("imports a document that reads the second time it is tried", async () => {
    const steps: string[] = [];
    let held = true;
    const once: ContentTreeImportIo = {
      ...io(steps),
      addFile: async (_id, parent, name) => {
        const path = at(parent, name);
        steps.push(`file:${path}`);
        if (path === "a.txt" && held) {
          held = false;
          throw unreadable();
        }
        return `/${path}`;
      },
    };
    const created = await importContentTree(input, twoFiles, once, JOB);
    expect(created.unreadable.count).toBe(0);
    expect(steps).toEqual([
      "create",
      "open",
      "file:a.txt",
      "file:b.txt",
      "file:a.txt",
      "close:whole",
    ]);
  });

  it("ends when the picked folder stops answering, keeping what got in", async () => {
    const steps: string[] = [];
    const gone: ContentTreeImportIo = {
      ...failingAt(steps, "b.txt", unreadable),
      folderAnswers: async () => false,
    };
    await expect(importContentTree(input, twoFiles, gone, JOB)).rejects.toMatchObject({
      code: VAULT_ERROR_CODES.IMPORT_SOURCE_GONE,
    });
    expect(steps).toEqual(["create", "open", "file:a.txt", "file:b.txt", "close:failed"]);
  });

  it("refuses before the create when the drive has no room", async () => {
    const steps: string[] = [];
    const noRoom: ContentTreeImportIo = {
      ...io(steps),
      importRoom: async () => {
        throw new RpcError(VAULT_ERROR_CODES.IMPORT_SPACE_SHORT, "short", {
          needed: 900,
          available: 100,
        });
      },
    };
    await expect(importContentTree(input, twoFiles, noRoom, JOB)).rejects.toMatchObject({
      code: VAULT_ERROR_CODES.IMPORT_SPACE_SHORT,
    });
    expect(steps).toEqual([]);
  });

  it("leaves out and names a document larger than the drive holds", async () => {
    const steps: string[] = [];
    const big = contentTreeFromFolderPick({
      folderName: "Photos",
      releaseSafTree: "content://tree/photos",
      files: [
        { relativePath: "Photos/a.txt", uri: "content://doc/a", size: 1 },
        { relativePath: "Photos/movie.mkv", uri: "content://doc/m", size: 5_000 },
      ],
    });
    const limited: ContentTreeImportIo = {
      ...io(steps),
      importRoom: async (request) => (request.largest > 4_000 ? 4_000 : null),
    };
    const created = await importContentTree(input, big, limited, JOB);
    expect(created.unreadable.items).toEqual([{ path: "Photos/movie.mkv", reason: "too_large" }]);
    expect(steps).toEqual(["create", "open", "file:a.txt:content://doc/a", "close:whole"]);
  });

  it("returns the cleanup error when deleting the failed vault also fails", async () => {
    const steps: string[] = [];
    const base = io(steps, "file");
    const failingAbort: ContentTreeImportIo = {
      ...base,
      abort: async () => {
        steps.push("abort");
        throw new Error("disk full");
      },
    };
    await expect(importContentTree(input, tree, failingAbort, JOB)).rejects.toThrow("disk full");
    expect(steps).toContain("abort");
    expect(steps.some((step) => step.startsWith("close"))).toBe(false);
  });
});

describe("createContentTreeRegistry", () => {
  const tree = contentTreeFromFolderPick({
    folderName: "Photos",
    releaseSafTree: "content://tree/photos",
    files: [{ relativePath: "Photos/a.txt", uri: "content://doc/a", size: 0 }],
  });

  it("drops the permission only after the wizard and every job are done", () => {
    const registry = createContentTreeRegistry();
    registry.remember(tree);
    registry.remember({ ...tree, files: [] });
    const first = registry.takeForJob(tree.directoryUri);
    expect(first?.files).toEqual([]);
    const next = { ...tree, files: [{ relativePath: "b.txt", uri: "content://doc/b", size: 0 }] };
    registry.remember(next);
    expect(registry.releaseJob(first!)).toBe(false);
    expect(registry.has(tree.directoryUri)).toBe(true);
    const second = registry.takeForJob(tree.directoryUri);
    expect(second?.files).toEqual(next.files);
    expect(registry.releaseJob(second!)).toBe(true);
    expect(registry.has(tree.directoryUri)).toBe(false);
    expect(registry.releaseWizard(tree.directoryUri)).toBe(false);
  });
});
