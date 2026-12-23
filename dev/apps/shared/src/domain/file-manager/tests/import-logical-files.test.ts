import { describe, expect, it } from "vitest";
import { RpcError } from "../../core-rpc/errors";
import { VAULT_ERROR_CODES } from "../../vault/errors/codes";
import { importLogicalFiles } from "../importLogicalFiles";
import { desktopImportsAtOnce, phoneImportsAtOnce } from "../importsAtOnce";

describe("importLogicalFiles", () => {
  it("imports PDFs and notes through importFile when there is no byte importer", async () => {
    const imported: string[] = [];
    const result = await importLogicalFiles(
      [
        { name: "doc.pdf", relativePath: "doc.pdf" },
        { name: "note.md", relativePath: "note.md" },
      ],
      {
        vaultId: "v",
        parentPath: "/",
        readContent: async (file) => `body:${file.name}`,
        ensureFolder: () => "/",
        importFile: (_id, parent, name, content) => {
          imported.push(`${parent}/${name}:${content}`);
          return `/${name}`;
        },
      },
    );
    expect(result.importedPaths).toEqual(["/doc.pdf", "/note.md"]);
    expect(result.skippedUnsupported).toBe(0);
    expect(imported).toEqual(["//doc.pdf:body:doc.pdf", "//note.md:body:note.md"]);
  });

  it("imports any type through importBinaryFile without reading as text", async () => {
    const read: string[] = [];
    const binary: string[] = [];
    const result = await importLogicalFiles(
      [
        { name: "demo.mkv", relativePath: "demo.mkv" },
        { name: "pack.zip", relativePath: "pack.zip" },
        { name: "pack.7z", relativePath: "pack.7z" },
        { name: "doc.pdf", relativePath: "doc.pdf" },
        { name: "song.mp3", relativePath: "song.mp3" },
        { name: "note.txt", relativePath: "note.txt" },
      ],
      {
        vaultId: "v",
        parentPath: "/",
        readContent: async (file) => {
          read.push(file.name);
          return "nope";
        },
        ensureFolder: () => "/",
        importFile: () => "/should-not",
        importBinaryFile: (_id, parent, name) => {
          binary.push(`${parent}/${name}`);
          return `/${name}`;
        },
      },
    );
    expect(read).toEqual([]);
    expect(binary).toEqual([
      "//demo.mkv",
      "//pack.zip",
      "//pack.7z",
      "//doc.pdf",
      "//song.mp3",
      "//note.txt",
    ]);
    expect(result.importedPaths).toEqual([
      "/demo.mkv",
      "/pack.zip",
      "/pack.7z",
      "/doc.pdf",
      "/song.mp3",
      "/note.txt",
    ]);
    expect(result.skippedUnsupported).toBe(0);
  });

  it("notifies onImported after each stored path", async () => {
    const seen: string[] = [];
    await importLogicalFiles(
      [
        { name: "a.txt", relativePath: "a.txt" },
        { name: "b.txt", relativePath: "nested/b.txt" },
      ],
      {
        vaultId: "v",
        parentPath: "/",
        readContent: async () => "x",
        ensureFolder: () => "/nested",
        importFile: (_id, parent, name) => `${parent === "/" ? "" : parent}/${name}`,
        onImported: (path, relativePath) => {
          seen.push(`${path}:${relativePath}`);
        },
      },
    );
    expect(seen).toEqual(["/a.txt:a.txt", "/nested/b.txt:nested/b.txt"]);
  });

  it("notifies onImportStart before each write, including queued files later in the batch", async () => {
    const events: string[] = [];
    await importLogicalFiles(
      [
        { name: "a.txt", relativePath: "a.txt" },
        { name: "b.txt", relativePath: "b.txt" },
      ],
      {
        vaultId: "v",
        parentPath: "/",
        readContent: async () => "x",
        ensureFolder: () => "/",
        importFile: () => "/should-not",
        importBinaryFile: (_id, _parent, name) => {
          events.push(`write:${name}`);
          return `/${name}`;
        },
        onImportStart: (path) => {
          events.push(`start:${path}`);
        },
      },
    );
    expect(events).toEqual(["start:/a.txt", "write:a.txt", "start:/b.txt", "write:b.txt"]);
  });

  it("stops the batch after a write failure", async () => {
    const written: string[] = [];
    const result = await importLogicalFiles(
      [
        { name: "a.txt", relativePath: "a.txt" },
        { name: "b.txt", relativePath: "b.txt" },
        { name: "c.txt", relativePath: "c.txt" },
      ],
      {
        vaultId: "v",
        parentPath: "/",
        readContent: async () => "x",
        ensureFolder: () => "/",
        importFile: (_id, _parent, name) => {
          if (name === "b.txt") throw new Error("write failed");
          written.push(name);
          return `/${name}`;
        },
      },
    );
    expect(written).toEqual(["a.txt"]);
    expect(result.importedPaths).toEqual(["/a.txt"]);
    expect(result.writeFailureName).toBe("b.txt");
  });

  it("stops queued files when the abort signal fires after the current write", async () => {
    const abort = new AbortController();
    const written: string[] = [];
    const result = await importLogicalFiles(
      [
        { name: "a.txt", relativePath: "a.txt" },
        { name: "b.txt", relativePath: "b.txt" },
        { name: "c.txt", relativePath: "c.txt" },
      ],
      {
        vaultId: "v",
        parentPath: "/",
        readContent: async () => "x",
        ensureFolder: () => "/",
        importFile: (_id, _parent, name) => {
          written.push(name);
          if (name === "a.txt") abort.abort();
          return `/${name}`;
        },
        signal: abort.signal,
      },
    );
    expect(written).toEqual(["a.txt"]);
    expect(result.importedPaths).toEqual(["/a.txt"]);
    expect(result.notReached).toBe(2);
    expect(result.writeFailureName).toBeNull();
  });

  it("counts no file as not reached when the batch was not stopped", async () => {
    const result = await importLogicalFiles(
      ["a.txt", "b.txt"].map((name) => ({ name, relativePath: name })),
      {
        vaultId: "v",
        parentPath: "/",
        readContent: async () => "x",
        ensureFolder: () => "/",
        importFile: (_id, _parent, name) => {
          if (name === "a.txt") {
            throw new RpcError(VAULT_ERROR_CODES.VAULT_STORE_INVALID, "refused");
          }
          return `/${name}`;
        },
      },
    );
    expect(result.writeFailureName).toBe("a.txt");
    expect(result.notReached).toBe(0);
  });

  it("hands a file named as Upriv's own to core, which numbers it", async () => {
    const imported: string[] = [];
    const result = await importLogicalFiles(
      [{ name: ".upriv-workspace.json", relativePath: "pack/.upriv-workspace.json" }],
      {
        vaultId: "v",
        parentPath: "/",
        readContent: async () => "{}",
        ensureFolder: () => "/pack",
        importFile: (_id, parent, name) => {
          imported.push(`${parent}/${name}`);
          return `${parent}/.upriv-workspace_2.json`;
        },
      },
    );
    expect(imported).toEqual(["/pack/.upriv-workspace.json"]);
    expect(result.importedPaths).toEqual(["/pack/.upriv-workspace_2.json"]);
    expect(result.renamed).toBe(0);
  });

  it("leaves out what every import skips, and counts it nowhere", async () => {
    const imported: string[] = [];
    const result = await importLogicalFiles(
      [
        { name: "config.toml", relativePath: "Notes/.upriv-meta/config.toml" },
        { name: ".upriv-plain-id", relativePath: "Notes/.upriv-plain-id" },
        { name: "a.txt", relativePath: "Notes/a.txt" },
      ],
      {
        vaultId: "v",
        parentPath: "/",
        readContent: async () => "body",
        ensureFolder: (_id, parent, name) => `${parent === "/" ? "" : parent}/${name}`,
        importFile: (_id, parent, name) => {
          imported.push(`${parent}/${name}`);
          return `${parent}/${name}`;
        },
      },
    );
    expect(imported).toEqual(["/Notes/a.txt"]);
    expect(result.importedPaths).toEqual(["/Notes/a.txt"]);
    expect(result.skippedUnsupported).toBe(0);
    expect(result.leftOut.count).toBe(0);
    expect(result.notReached).toBe(0);
  });

  it("counts each folder and file that got in whose name core made portable", async () => {
    const result = await importLogicalFiles(
      [
        { name: "c?.txt", relativePath: "a:b/c?.txt" },
        { name: "ok.txt", relativePath: "a:b/ok.txt" },
        { name: "aux.txt", relativePath: "x/aux.txt" },
        { name: "lost*.txt", relativePath: "x/lost*.txt" },
      ],
      {
        vaultId: "v",
        parentPath: "/",
        readContent: async () => "",
        ensureFolder: (_id, _parent, name) => `/${name}`,
        importFile: () => "/no",
        importBinaryFile: async (_id, parent, name) => {
          if (name === "lost*.txt") {
            throw new RpcError(VAULT_ERROR_CODES.IMPORT_SOURCE_UNREADABLE, "unreadable", {
              reason: "unreadable",
            });
          }
          return `${parent}/${name}`;
        },
      },
    );
    expect(result.importedPaths).toHaveLength(3);
    expect(result.leftOut.count).toBe(1);
    // The folder `a:b` once, `c?.txt`, and `aux.txt`; not the file left out.
    expect(result.renamed).toBe(3);
  });

  it("counts a thrown unsupported read as skip, not left out", async () => {
    const result = await importLogicalFiles([{ name: "x.bin", relativePath: "x.bin" }], {
      vaultId: "v",
      parentPath: "/",
      readContent: async () => {
        throw new Error("unsupported");
      },
      ensureFolder: () => "/",
      importFile: () => "/x.bin",
    });
    expect(result.importedPaths).toEqual([]);
    expect(result.skippedUnsupported).toBe(1);
    expect(result.leftOut.count).toBe(0);
  });

  it("leaves out a file whose read fails and imports the rest", async () => {
    const result = await importLogicalFiles(
      [
        { name: "a.txt", relativePath: "pack/a.txt" },
        { name: "b.txt", relativePath: "pack/b.txt" },
      ],
      {
        vaultId: "v",
        parentPath: "/",
        readContent: async (file) => {
          if (file.name === "a.txt") throw new Error("read failed");
          return "body";
        },
        ensureFolder: () => "/pack",
        importFile: (_id, parent, name) => `${parent}/${name}`,
      },
    );
    expect(result.importedPaths).toEqual(["/pack/b.txt"]);
    expect(result.leftOut).toEqual({
      count: 1,
      items: [{ path: "pack/a.txt", reason: "unreadable" }],
      whole: false,
    });
    expect(result.writeFailureName).toBeNull();
  });

  it.each([1, 3])(
    "leaves out a file core could not read twice, with why, and goes on (%i at once)",
    async (importsAtOnce) => {
      const dropped: string[] = [];
      const tries: string[] = [];
      const result = await importLogicalFiles(
        [
          { name: "a.txt", relativePath: "pack/a.txt" },
          { name: "b.txt", relativePath: "pack/b.txt" },
          { name: "c.txt", relativePath: "pack/c.txt" },
        ],
        {
          vaultId: "v",
          parentPath: "/",
          readContent: async () => "",
          ensureFolder: () => "/pack",
          importFile: () => null,
          importsAtOnce,
          importBinaryFile: async (_id, parent, name) => {
            tries.push(name);
            if (name === "b.txt") {
              throw new RpcError(VAULT_ERROR_CODES.IMPORT_SOURCE_UNREADABLE, "no", {
                path: "/home/a/pack/b.txt",
                reason: "permission",
              });
            }
            return `${parent}/${name}`;
          },
          onImportDropped: (_path, relativePath) => dropped.push(relativePath),
        },
      );
      expect(result.importedPaths).toEqual(["/pack/a.txt", "/pack/c.txt"]);
      expect(result.leftOut.items).toEqual([{ path: "pack/b.txt", reason: "permission" }]);
      expect(result.writeFailureName).toBeNull();
      // Tried once more after the rest, and dropped each time.
      expect(tries.filter((name) => name === "b.txt")).toHaveLength(2);
      expect(tries[tries.length - 1]).toBe("b.txt");
      expect(dropped).toEqual(["pack/b.txt", "pack/b.txt"]);
    },
  );

  it("imports a file that reads the second time it is tried", async () => {
    let held = true;
    const result = await importLogicalFiles(
      [
        { name: "a.txt", relativePath: "a.txt" },
        { name: "b.txt", relativePath: "b.txt" },
      ],
      {
        vaultId: "v",
        parentPath: "/",
        readContent: async () => "",
        ensureFolder: () => "/",
        importFile: () => null,
        importBinaryFile: async (_id, _parent, name) => {
          if (name === "a.txt" && held) {
            // Another program lets go of it once the rest is in.
            held = false;
            throw new RpcError(VAULT_ERROR_CODES.IMPORT_SOURCE_UNREADABLE, "busy", {
              reason: "unreadable",
            });
          }
          return `/${name}`;
        },
      },
    );
    expect(result.importedPaths).toEqual(["/a.txt", "/b.txt"]);
    expect(result.leftOut.count).toBe(0);
  });

  it("names a dropped folder none of whose files got in as one line", async () => {
    const result = await importLogicalFiles(
      ["Trip/day0/a.jpg", "Trip/day0/b.jpg", "Trip/day1/c.jpg"].map((relativePath) => ({
        name: relativePath.split("/").pop() ?? "",
        relativePath,
      })),
      {
        vaultId: "v",
        parentPath: "/",
        readContent: async () => "",
        ensureFolder: async (_id, parent, name) =>
          parent === "/" ? `/${name}` : `${parent}/${name}`,
        importFile: () => null,
        importBinaryFile: async (_id, parent, name) => {
          if (parent === "/Trip/day0") {
            throw new RpcError(VAULT_ERROR_CODES.IMPORT_SOURCE_UNREADABLE, "no", {
              reason: "permission",
            });
          }
          return `${parent}/${name}`;
        },
      },
    );
    expect(result.leftOut).toEqual({
      count: 2,
      items: [{ path: "Trip/day0", reason: "permission", files: 2 }],
      whole: false,
    });
  });

  it("ends the batch when core says what it came from is gone", async () => {
    const started: string[] = [];
    const result = await importLogicalFiles(
      ["a.txt", "b.txt", "c.txt"].map((name) => ({ name, relativePath: name })),
      {
        vaultId: "v",
        parentPath: "/",
        readContent: async () => "",
        ensureFolder: () => "/",
        importFile: () => null,
        importBinaryFile: async (_id, _parent, name) => {
          started.push(name);
          if (name === "b.txt") throw new RpcError(VAULT_ERROR_CODES.IMPORT_SOURCE_GONE, "gone");
          return `/${name}`;
        },
      },
    );
    expect(started).toEqual(["a.txt", "b.txt"]);
    expect(result.sourceGone).toBe(true);
    expect(result.importedPaths).toEqual(["/a.txt"]);
    expect(result.leftOut.count).toBe(0);
  });

  it("ends the batch when a file is gone and what it came from no longer answers", async () => {
    let answers = true;
    const result = await importLogicalFiles(
      ["a.txt", "b.txt", "c.txt"].map((name) => ({ name, relativePath: name })),
      {
        vaultId: "v",
        parentPath: "/",
        readContent: async () => "",
        ensureFolder: () => "/",
        importFile: () => null,
        importBinaryFile: async (_id, _parent, name) => {
          if (name === "a.txt") return "/a.txt";
          answers = false;
          throw new RpcError(VAULT_ERROR_CODES.IMPORT_SOURCE_UNREADABLE, "gone", {
            reason: "missing",
          });
        },
        sourceAnswers: async () => answers,
      },
    );
    expect(result.sourceGone).toBe(true);
    expect(result.importedPaths).toEqual(["/a.txt"]);
    expect(result.leftOut.count).toBe(0);
  });

  it("treats a thrown ensureFolder as import_write_failed and stops the batch", async () => {
    const imported: string[] = [];
    const result = await importLogicalFiles(
      [
        { name: "a.txt", relativePath: "pack/a.txt" },
        { name: "b.txt", relativePath: "pack/b.txt" },
      ],
      {
        vaultId: "v",
        parentPath: "/",
        readContent: async () => "body",
        ensureFolder: async () => {
          throw new Error("timeout");
        },
        importFile: (_id, _parent, name) => {
          imported.push(name);
          return `/${name}`;
        },
      },
    );
    expect(result.writeFailureName).toBe("a.txt");
    expect(result.importedPaths).toEqual([]);
    expect(imported).toEqual([]);
  });

  it("treats a thrown importFile as import_write_failed, not a skip toast", async () => {
    const result = await importLogicalFiles([{ name: "a.txt", relativePath: "a.txt" }], {
      vaultId: "v",
      parentPath: "/",
      readContent: async () => "body",
      ensureFolder: () => "/",
      importFile: async () => {
        throw new Error("write failed");
      },
    });
    expect(result.writeFailureName).toBe("a.txt");
    expect(result.importedPaths).toEqual([]);
  });

  it("keeps two byte imports in flight and returns paths in start order", async () => {
    const names = ["a.txt", "b.txt", "c.txt", "d.txt"];
    let running = 0;
    let maxRunning = 0;
    const release: Array<() => void> = [];
    const pending = importLogicalFiles(
      names.map((name) => ({ name, relativePath: name })),
      {
        vaultId: "v",
        parentPath: "/",
        importsAtOnce: 2,
        readContent: async () => "",
        ensureFolder: () => "/",
        importFile: () => "/no",
        importBinaryFile: (_id, _parent, name) =>
          new Promise((resolve) => {
            running += 1;
            maxRunning = Math.max(maxRunning, running);
            release.push(() => {
              running -= 1;
              resolve(`/${name}`);
            });
          }),
      },
    );
    await waitUntil(() => release.length >= 2);
    expect(release).toHaveLength(2);
    expect(maxRunning).toBe(2);
    release[0]?.();
    release[1]?.();
    await waitUntil(() => release.length >= 4);
    expect(maxRunning).toBe(2);
    release[2]?.();
    release[3]?.();
    const result = await pending;
    expect(result.importedPaths).toEqual(["/a.txt", "/b.txt", "/c.txt", "/d.txt"]);
    expect(result.writeFailureName).toBeNull();
  });

  it("finishes a write already started after a failure and does not start another", async () => {
    const started: string[] = [];
    let releaseFailure: (() => void) | undefined;
    const holdFailure = new Promise<void>((resolve) => {
      releaseFailure = resolve;
    });
    const pending = importLogicalFiles(
      ["a.txt", "b.txt", "c.txt"].map((name) => ({ name, relativePath: name })),
      {
        vaultId: "v",
        parentPath: "/",
        importsAtOnce: 2,
        readContent: async () => "",
        ensureFolder: () => "/",
        importFile: () => "/no",
        importBinaryFile: async (_id, _parent, name) => {
          started.push(name);
          if (name === "a.txt") {
            await holdFailure;
            throw new Error("write failed");
          }
          await delay(40);
          return `/${name}`;
        },
      },
    );
    await waitUntil(() => started.length >= 2);
    releaseFailure?.();
    const result = await pending;
    expect(started).toEqual(["a.txt", "b.txt"]);
    expect(result.writeFailureName).toBe("a.txt");
    expect(result.importedPaths).toEqual(["/b.txt"]);
  });

  it("stops the next byte import when the batch is aborted", async () => {
    const abort = new AbortController();
    const started: string[] = [];
    const result = await importLogicalFiles(
      ["a.txt", "b.txt", "c.txt"].map((name) => ({ name, relativePath: name })),
      {
        vaultId: "v",
        parentPath: "/",
        importsAtOnce: 2,
        signal: abort.signal,
        readContent: async () => "",
        ensureFolder: () => "/",
        importFile: () => "/no",
        importBinaryFile: async (_id, _parent, name) => {
          started.push(name);
          if (name === "a.txt") abort.abort();
          return `/${name}`;
        },
      },
    );
    expect(started).not.toContain("c.txt");
    expect(result.importedPaths).toContain("/a.txt");
    expect(result.writeFailureName).toBeNull();
  });

  it("names a file already left out when the batch stops before the next file", async () => {
    const abort = new AbortController();
    let reads = 0;
    const result = await importLogicalFiles(
      ["a.txt", "b.txt"].map((name) => ({ name, relativePath: name })),
      {
        vaultId: "v",
        parentPath: "/",
        signal: abort.signal,
        readContent: async (file) => {
          reads += 1;
          if (file.name === "a.txt") {
            abort.abort();
            throw new Error("denied");
          }
          return "b";
        },
        ensureFolder: () => "/",
        importFile: async (_id, _parent, name) => `/${name}`,
      },
    );
    expect(reads).toBe(1);
    expect(result.importedPaths).toEqual([]);
    expect(result.leftOut).toEqual({
      count: 1,
      items: [{ path: "a.txt", reason: "unreadable" }],
      whole: false,
    });
    expect(result.notReached).toBe(1);
  });
});

describe("importLogicalFiles folders", () => {
  const photos = Array.from({ length: 12 }, (_, index) => ({
    name: `IMG_${index}.jpg`,
    relativePath: `Trip/day${index % 3}/IMG_${index}.jpg`,
  }));

  it.each([1, 4])("asks core for each folder once per batch (%i at once)", async (atOnce) => {
    const ensured: string[] = [];
    const written: string[] = [];
    const result = await importLogicalFiles(photos, {
      vaultId: "v",
      parentPath: "/",
      importsAtOnce: atOnce,
      readContent: async () => "",
      ensureFolder: async (_id, parent, name) => {
        ensured.push(`${parent}|${name}`);
        return parent === "/" ? `/${name}` : `${parent}/${name}`;
      },
      importFile: () => "/no",
      importBinaryFile: async (_id, parent, name) => {
        written.push(`${parent}/${name}`);
        return `${parent}/${name}`;
      },
    });
    expect(ensured.sort()).toEqual(["/Trip|day0", "/Trip|day1", "/Trip|day2", "/|Trip"]);
    expect(result.importedPaths).toHaveLength(12);
    expect(written).toContain("/Trip/day2/IMG_5.jpg");
  });

  it.each([1, 4])(
    "drops the files of a folder deleted meanwhile and imports the rest (%i at once)",
    async (importsAtOnce) => {
      const gone = new RpcError(VAULT_ERROR_CODES.PATH_NOT_FOUND, "folder deleted");
      const dropped: string[] = [];
      const result = await importLogicalFiles(photos, {
        vaultId: "v",
        parentPath: "/",
        importsAtOnce,
        readContent: async () => "",
        // day2 was never made: core refuses it the way it refuses a folder under a deleted one.
        ensureFolder: async (_id, parent, name) => {
          if (name === "day2") throw gone;
          return parent === "/" ? `/${name}` : `${parent}/${name}`;
        },
        importFile: () => "/no",
        // day1 was deleted after core made it.
        importBinaryFile: async (_id, parent, name) => {
          if (parent === "/Trip/day1") throw gone;
          return `${parent}/${name}`;
        },
        onImportDropped: (path) => dropped.push(path),
      });
      expect(result.importedPaths.sort()).toEqual([
        "/Trip/day0/IMG_0.jpg",
        "/Trip/day0/IMG_3.jpg",
        "/Trip/day0/IMG_6.jpg",
        "/Trip/day0/IMG_9.jpg",
      ]);
      expect(dropped.sort()).toEqual([
        "/Trip/day1/IMG_1.jpg",
        "/Trip/day1/IMG_10.jpg",
        "/Trip/day1/IMG_4.jpg",
        "/Trip/day1/IMG_7.jpg",
      ]);
      expect(result.writeFailureName).toBeNull();
      expect(result.leftOut.count).toBe(0);
    },
  );

  it("drops a file whose folder is gone, and asks again for the next file's", async () => {
    let calls = 0;
    const result = await importLogicalFiles(photos.slice(0, 2), {
      vaultId: "v",
      parentPath: "/",
      readContent: async () => "",
      ensureFolder: async () => {
        calls += 1;
        return null;
      },
      importFile: () => "/no",
      importBinaryFile: async () => "/never",
    });
    expect(calls).toBe(2);
    expect(result.importedPaths).toEqual([]);
    expect(result.leftOut.count).toBe(0);
    expect(result.writeFailureName).toBeNull();
  });

  it("skips internal paths with Windows backslashes and expands the landed folder on collision", async () => {
    const ensured: string[] = [];
    const result = await importLogicalFiles(
      [
        { name: "config.toml", relativePath: ".upriv-meta\\config.toml" },
        { name: ".upriv-plain-marker", relativePath: "sub\\.upriv-plain-marker" },
        { name: "a.jpg", relativePath: "Photos/sub/a.jpg" },
      ],
      {
        vaultId: "v",
        parentPath: "/docs",
        readContent: async () => "body",
        ensureFolder: async (_id, parent, name) => {
          ensured.push(`${parent}:${name}`);
          // Simulate a collision where `Photos` already exists as a file.
          const leaf = name === "Photos" ? "Photos_2" : name;
          return `${parent}/${leaf}`;
        },
        importFile: (_id, parent, name) => `${parent}/${name}`,
      },
    );
    expect(ensured).toEqual(["/docs:Photos", "/docs/Photos_2:sub"]);
    expect(result.importedPaths).toEqual(["/docs/Photos_2/sub/a.jpg"]);
    expect(result.foldersToExpand).toEqual(["/docs", "/docs/Photos_2", "/docs/Photos_2/sub"]);
    expect(result.writeFailureName).toBeNull();
  });
});

describe("how many files go to core at once", () => {
  it("sends many by their path, and few whose bytes the app reads itself", () => {
    const picked = { osPath: "/home/a/pack/a.txt" };
    expect(desktopImportsAtOnce([picked, picked])).toBe(64);
    expect(desktopImportsAtOnce([picked, {}])).toBe(4);
    expect(desktopImportsAtOnce([{ osPath: "" }])).toBe(4);
  });

  it("keeps a phone within the threads of its import lane", () => {
    expect([1, 2, 4, 8].map(phoneImportsAtOnce)).toEqual([1, 1, 2, 2]);
  });
});

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timers = globalThis as {
      setTimeout?: (fn: () => void, ms: number) => void;
    };
    if (!timers.setTimeout) {
      resolve();
      return;
    }
    timers.setTimeout(resolve, ms);
  });
}

function waitUntil(ready: () => boolean): Promise<void> {
  const started = Date.now();
  const poll = async (): Promise<void> => {
    if (ready()) return;
    if (Date.now() - started > 2000) {
      throw new Error("timed out waiting for the imports");
    }
    await delay(1);
    return poll();
  };
  return poll();
}
