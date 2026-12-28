import { afterEach, describe, expect, it, vi } from "vitest";
import type { DragEvent } from "react";
import {
  filesFromFileInput,
  isOsFileDrag,
  isPotentialOsFileDrag,
  listFilesFromOsDropSnapshot,
  pickedFolderSnapshot,
  snapshotLooksLikeOsImport,
  snapshotOsFileDrop,
  type OsDropSnapshot,
} from "../osFileDrop";

function dragEvent(partial: Partial<DataTransfer>): DragEvent {
  return { dataTransfer: partial as DataTransfer } as DragEvent;
}

async function snapshotFiles(snapshot: OsDropSnapshot) {
  return (await listFilesFromOsDropSnapshot(snapshot)).files;
}

function droppedFiles(event: DragEvent) {
  return snapshotFiles(snapshotOsFileDrop(event));
}

describe("isOsFileDrag", () => {
  it("detects Files type", () => {
    expect(isOsFileDrag(dragEvent({ types: ["Files"] }))).toBe(true);
    expect(isOsFileDrag(dragEvent({ types: ["text/plain"] }))).toBe(false);
  });

  it("detects a FileList on drop even when types is empty", () => {
    const file = new File(["x"], "a.txt");
    expect(isOsFileDrag(dragEvent({ types: [], files: [file] as unknown as FileList }))).toBe(true);
  });

  it("detects DOMStringList-like types", () => {
    const types = {
      length: 1,
      contains: (type: string) => type === "Files",
      item: (index: number) => (index === 0 ? "Files" : null),
    };
    expect(isOsFileDrag(dragEvent({ types: types as unknown as DataTransfer["types"] }))).toBe(
      true,
    );
  });

  it("recognizes a portal or Nautilus drag", () => {
    expect(isOsFileDrag(dragEvent({ types: ["application/vnd.portal.filetransfer"] }))).toBe(true);
    expect(isOsFileDrag(dragEvent({ types: ["x-special/gnome-copied-files"] }))).toBe(true);
  });
});

describe("isPotentialOsFileDrag", () => {
  it("accepts an empty type list so a Linux dragover can still drop", () => {
    expect(isPotentialOsFileDrag(dragEvent({ types: [] }))).toBe(true);
    expect(isPotentialOsFileDrag(dragEvent({ types: ["text/plain"] }))).toBe(false);
  });
});

describe("filesFromFileInput", () => {
  it("returns empty for null", () => {
    expect(filesFromFileInput(null)).toEqual([]);
  });

  it("skips empty names and maps relative paths", () => {
    const files = [new File(["a"], "note.md"), new File(["b"], "")] as unknown as FileList;
    Object.defineProperty(files, "length", { value: 2 });
    files[0] = new File(["a"], "note.md");
    files[1] = new File(["b"], "");

    const result = filesFromFileInput(files);
    expect(result).toHaveLength(1);
    expect(result[0]?.relativePath).toBe("note.md");
  });
});

describe("listFilesFromOsDropSnapshot", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("pathsOnly records the folder path without reading directory entries", async () => {
    const readEntries = vi.fn();
    vi.stubGlobal("window", {
      upriv: { getPathForFile: () => "/tmp/Photos" },
    });
    const folder = new File([], "Photos");
    const transfer = {
      items: [
        {
          kind: "file",
          getAsFile: () => folder,
          webkitGetAsEntry: () => ({
            isFile: false,
            isDirectory: true,
            name: "Photos",
            createReader: () => ({ readEntries }),
          }),
        },
      ],
      files: [folder],
      getData: () => "",
    } as unknown as DataTransfer;
    const snapshot = snapshotOsFileDrop(dragEvent(transfer), { pathsOnly: true });
    expect(snapshot.osPaths).toEqual(["/tmp/Photos"]);
    expect(await snapshot.pending).toEqual({ files: [], blocked: [] });
    expect(readEntries).not.toHaveBeenCalled();
  });

  it("returns empty when transfer is missing", async () => {
    expect(await droppedFiles({ dataTransfer: null } as unknown as DragEvent)).toEqual([]);
  });

  it("falls back to transfer.files", async () => {
    const file = new File(["x"], "import.txt");
    const transfer = {
      items: [],
      files: [file],
    } as unknown as DataTransfer;
    const result = await droppedFiles(dragEvent(transfer));
    expect(result).toEqual([{ file, relativePath: "import.txt" }]);
  });

  it("uses getAsFile when webkit entry is missing", async () => {
    const file = new File(["y"], "from-item.md");
    const item = {
      kind: "file",
      getAsFile: () => file,
    };
    const transfer = {
      items: [item],
      files: [],
    } as unknown as DataTransfer;
    const result = await droppedFiles(dragEvent(transfer));
    expect(result).toEqual([{ file, relativePath: "from-item.md" }]);
  });

  it("keeps snapshotted files after dataTransfer is cleared", async () => {
    const file = new File(["x"], "import.txt");
    const transfer = {
      types: ["Files"],
      items: [{ kind: "file", getAsFile: () => file }],
      files: [file],
    } as unknown as DataTransfer;
    const snapshot = snapshotOsFileDrop(dragEvent(transfer));
    (transfer as unknown as { items: unknown[] }).items = [];
    (transfer as unknown as { files: File[] }).files = [];
    expect(await snapshotFiles(snapshot)).toEqual([{ file, relativePath: "import.txt" }]);
  });

  it("recovers a basename from getPathForFile when File.name is empty", async () => {
    vi.stubGlobal("window", {
      upriv: { getPathForFile: () => "/tmp/photos/beach.jpg" },
    });
    const file = new File(["img"], "");
    const transfer = {
      items: [],
      files: [file],
    } as unknown as DataTransfer;
    const result = await droppedFiles(dragEvent(transfer));
    expect(result).toHaveLength(1);
    expect(result[0]?.file.name).toBe("beach.jpg");
    expect(result[0]?.relativePath).toBe("beach.jpg");
  });

  it("collects file: URIs when FileList is empty", () => {
    const transfer = {
      items: [],
      files: [],
      getData: (type: string) => (type === "text/uri-list" ? "file:///tmp/hello.txt" : ""),
    } as unknown as DataTransfer;
    const snapshot = snapshotOsFileDrop(dragEvent(transfer));
    expect(snapshot.osPaths).toEqual(["/tmp/hello.txt"]);
    expect(snapshotLooksLikeOsImport(snapshot)).toBe(true);
  });

  it("collects Windows and macOS file: URIs", () => {
    const windows = {
      items: [],
      files: [],
      getData: (type: string) =>
        type === "text/uri-list" ? "file:///C:/Users/vini/a.txt\r\n" : "",
    } as unknown as DataTransfer;
    expect(snapshotOsFileDrop(dragEvent(windows)).osPaths).toEqual(["C:/Users/vini/a.txt"]);

    const mac = {
      items: [],
      files: [],
      getData: (type: string) =>
        type === "text/uri-list" ? "file:///Users/vini/My%20File.txt" : "",
    } as unknown as DataTransfer;
    expect(snapshotOsFileDrop(dragEvent(mac)).osPaths).toEqual(["/Users/vini/My File.txt"]);
  });

  it("walks a folder chosen in the picker as a dropped one, its empty folders included", async () => {
    const statDroppedPaths = vi.fn(async () => ({
      files: [{ relativePath: "Trip/a.txt", osPath: "/tmp/Trip/a.txt", size: 1 }],
      folders: ["Trip", "Trip/empty"],
    }));
    vi.stubGlobal("window", { upriv: { statDroppedPaths } });
    const listed = await listFilesFromOsDropSnapshot(pickedFolderSnapshot("/tmp/Trip"));
    expect(statDroppedPaths).toHaveBeenCalledWith(["/tmp/Trip"]);
    expect(listed.files.map((file) => file.relativePath)).toEqual(["Trip/a.txt"]);
    expect(listed.folders).toEqual(["Trip", "Trip/empty"]);
    expect(listed.blocked).toBeNull();
  });

  it("lists a dropped file by its path and size, with none of its bytes", async () => {
    vi.stubGlobal("window", {
      upriv: {
        statDroppedPaths: async () => ({
          files: [{ relativePath: "demo.mkv", osPath: "/tmp/demo.mkv", size: 80 * 1024 * 1024 }],
        }),
      },
    });
    const transfer = {
      items: [],
      files: [],
      getData: (type: string) => (type === "text/uri-list" ? "file:///tmp/demo.mkv" : ""),
    } as unknown as DataTransfer;
    const files = await droppedFiles(dragEvent(transfer));
    expect(files).toHaveLength(1);
    expect(files[0]?.relativePath).toBe("demo.mkv");
    expect(files[0]?.osPath).toBe("/tmp/demo.mkv");
    expect(files[0]?.byteSize).toBe(80 * 1024 * 1024);
    expect(files[0]?.file.size).toBe(0);
  });

  it("walks a folder even when the dropped File reports a non-zero size", async () => {
    vi.stubGlobal("window", {
      upriv: {
        getPathForFile: () => "/tmp/photos",
        statDroppedPaths: async () => ({
          files: [
            { relativePath: "photos/a.txt", osPath: "/tmp/photos/a.txt", size: 4 },
            { relativePath: "photos/b.txt", osPath: "/tmp/photos/b.txt", size: 5 },
          ],
        }),
      },
    });
    const folder = new File(["not-a-directory"], "photos");
    const transfer = {
      items: [],
      files: [folder],
      getData: () => "",
    } as unknown as DataTransfer;
    const files = await droppedFiles(dragEvent(transfer));
    expect(files.map((file) => file.relativePath)).toEqual(["photos/a.txt", "photos/b.txt"]);
  });

  it("resolves an XDG portal transfer key through retrievePortalDrop", async () => {
    vi.stubGlobal("window", {
      upriv: {
        retrievePortalDrop: async () => ["/tmp/portal-note.txt"],
        statDroppedPaths: async () => ({
          files: [{ relativePath: "portal-note.txt", osPath: "/tmp/portal-note.txt", size: 3 }],
        }),
      },
    });
    const transfer = {
      items: [],
      files: [],
      getData: (type: string) =>
        type === "application/vnd.portal.filetransfer" ? "portal-key-1" : "",
    } as unknown as DataTransfer;
    const snapshot = snapshotOsFileDrop(dragEvent(transfer));
    expect(snapshot.portalKey).toBe("portal-key-1");
    expect(snapshotLooksLikeOsImport(snapshot)).toBe(true);
    const files = await snapshotFiles(snapshot);
    expect(files[0]?.osPath).toBe("/tmp/portal-note.txt");
  });

  it("reads Nautilus gnome-copied-files URIs", () => {
    const transfer = {
      items: [],
      files: [],
      getData: (type: string) =>
        type === "x-special/gnome-copied-files" ? "copy\nfile:///tmp/note.txt\n" : "",
    } as unknown as DataTransfer;
    const snapshot = snapshotOsFileDrop(dragEvent(transfer));
    expect(snapshot.osPaths).toEqual(["/tmp/note.txt"]);
  });

  it("does not walk a file that already sits inside a dropped folder", async () => {
    const seen: string[][] = [];
    vi.stubGlobal("window", {
      upriv: {
        getPathForFile: (file: File) =>
          file.name === "photos" ? "/tmp/photos" : "/tmp/photos/a.txt",
        statDroppedPaths: async (paths: string[]) => {
          seen.push(paths);
          return {
            files: [{ relativePath: "photos/a.txt", osPath: "/tmp/photos/a.txt", size: 4 }],
          };
        },
      },
    });
    const folder = new File(["dir"], "photos");
    const child = new File(["a"], "a.txt");
    const transfer = {
      items: [],
      files: [folder, child],
      getData: () => "",
    } as unknown as DataTransfer;
    await droppedFiles(dragEvent(transfer));
    expect(seen[0]).toEqual(["/tmp/photos"]);
  });

  it("treats Windows drive paths as the same folder when only the drive letter case differs", async () => {
    const seen: string[][] = [];
    vi.stubGlobal("window", {
      upriv: {
        getPathForFile: (file: File) => (file.name === "Photos" ? "C:\\Photos" : "c:/photos/a.txt"),
        statDroppedPaths: async (paths: string[]) => {
          seen.push(paths);
          return {
            files: [{ relativePath: "Photos/a.txt", osPath: "C:\\Photos\\a.txt", size: 4 }],
          };
        },
      },
    });
    const folder = new File(["dir"], "Photos");
    const child = new File(["a"], "a.txt");
    const transfer = {
      items: [],
      files: [folder, child],
      getData: () => "",
    } as unknown as DataTransfer;
    await droppedFiles(dragEvent(transfer));
    expect(seen[0]).toEqual(["C:/Photos"]);
  });

  it("does not import a directory placeholder when the walk finds no files", async () => {
    vi.stubGlobal("window", {
      upriv: {
        getPathForFile: () => "/tmp/empty-dir",
        statDroppedPaths: async () => ({ files: [] }),
      },
    });
    const folder = new File(["dir"], "empty-dir");
    const transfer = {
      items: [],
      files: [folder],
      getData: () => "",
    } as unknown as DataTransfer;
    const files = await droppedFiles(dragEvent(transfer));
    expect(files).toEqual([]);
  });

  it("keeps Linux paths distinct when only letter case differs", async () => {
    const seen: string[][] = [];
    vi.stubGlobal("window", {
      upriv: {
        getPathForFile: (file: File) =>
          file.name === "Photos" ? "/tmp/Photos" : "/tmp/photos/a.txt",
        statDroppedPaths: async (paths: string[]) => {
          seen.push(paths);
          return { files: [] };
        },
      },
    });
    const folder = new File(["dir"], "Photos");
    const child = new File(["a"], "a.txt");
    const transfer = {
      items: [],
      files: [folder, child],
      getData: () => "",
    } as unknown as DataTransfer;
    await droppedFiles(dragEvent(transfer));
    expect(seen[0]).toEqual(["/tmp/Photos", "/tmp/photos/a.txt"]);
  });

  it("reports a truncated OS listing without dropping the files that were listed", async () => {
    vi.stubGlobal("window", {
      upriv: {
        statDroppedPaths: async () => ({
          files: [{ relativePath: "a.txt", osPath: "/tmp/a.txt", size: 1 }],
          unreadable: [],
          truncated: true,
        }),
      },
    });
    const transfer = {
      items: [],
      files: [],
      getData: (type: string) => (type === "text/uri-list" ? "file:///tmp/a.txt" : ""),
    } as unknown as DataTransfer;
    const listed = await listFilesFromOsDropSnapshot(snapshotOsFileDrop(dragEvent(transfer)));
    expect(listed.truncated).toBe(true);
    expect(listed.files.map((file) => file.relativePath)).toEqual(["a.txt"]);
  });

  it("keeps the browser file when the OS path cannot be read", async () => {
    vi.stubGlobal("window", {
      upriv: {
        getPathForFile: () => "/tmp/secret.txt",
        statDroppedPaths: async () => ({
          files: [],
          unreadable: [{ osPath: "/tmp/secret.txt", reason: "permission" }],
        }),
      },
    });
    const file = new File(["hello"], "secret.txt");
    const transfer = {
      items: [],
      files: [file],
      getData: () => "",
    } as unknown as DataTransfer;
    const listed = await listFilesFromOsDropSnapshot(snapshotOsFileDrop(dragEvent(transfer)));
    expect(listed.files).toHaveLength(1);
    expect(listed.files[0]?.osPath).toBeUndefined();
    expect(listed.files[0]?.file.size).toBe(5);
    expect(await listed.files[0]?.file.text()).toBe("hello");
    expect(listed.blocked).toBeNull();
  });

  it("names what the drop cannot import, and the rest stays listed", async () => {
    vi.stubGlobal("window", {
      upriv: {
        getPathForFile: () => undefined,
        statDroppedPaths: async () => ({
          files: [{ relativePath: "Work/a.txt", osPath: "/tmp/Work/a.txt", size: 1 }],
          unreadable: [{ osPath: "/tmp/gone.txt", reason: "missing" }],
          blocked: [
            { path: "Work/db", reason: "permission" },
            { path: "Work/agent.sock", reason: "special" },
          ],
          blockedCount: 702,
          truncated: false,
        }),
      },
    });
    const transfer = {
      items: [],
      files: [],
      getData: (type: string) =>
        type === "text/uri-list" ? "file:///tmp/Work\nfile:///tmp/gone.txt" : "",
    } as unknown as DataTransfer;
    const listed = await listFilesFromOsDropSnapshot(snapshotOsFileDrop(dragEvent(transfer)));
    expect(listed.files.map((file) => file.relativePath)).toEqual(["Work/a.txt"]);
    expect(listed.blocked).toEqual({
      count: 703,
      items: [
        { path: "Work/agent.sock", reason: "special" },
        { path: "Work/db", reason: "permission" },
        { path: "gone.txt", reason: "missing" },
      ],
      whole: false,
    });
  });

  /** A dropped `old` folder: `a.txt`, and a file whose name is not text. */
  function oldFolderDrop(): DragEvent {
    const readable = {
      isFile: true,
      isDirectory: false,
      name: "a.txt",
      file: (done: (file: File) => void) => done(new File(["a"], "a.txt")),
    };
    const unreadable = {
      isFile: true,
      isDirectory: false,
      name: "f\uFFFDrias.txt",
      file: (_done: unknown, fail: (error: DOMException) => void) =>
        fail(new DOMException("malformed", "EncodingError")),
    };
    const batches = [[readable, unreadable], []];
    const folder = {
      isFile: false,
      isDirectory: true,
      name: "old",
      createReader: () => ({
        readEntries: (done: (batch: unknown[]) => void) => done(batches.shift() ?? []),
      }),
    };
    return dragEvent({
      items: [{ kind: "file", getAsFile: () => null, webkitGetAsEntry: () => folder }],
      files: [new File([], "old")],
      getData: () => "",
    } as unknown as DataTransfer);
  }

  it("takes the main process's walk over what the browser cannot read", async () => {
    vi.stubGlobal("window", {
      upriv: {
        getPathForFile: () => "/tmp/old",
        statDroppedPaths: async () => ({
          files: [{ relativePath: "old/a.txt", osPath: "/tmp/old/a.txt", size: 1 }],
          blocked: [{ path: "old/f\uFFFDrias.txt", reason: "name" }],
          blockedCount: 1,
        }),
      },
    });
    const listed = await listFilesFromOsDropSnapshot(snapshotOsFileDrop(oldFolderDrop()));
    expect(listed.files.map((file) => file.osPath)).toEqual(["/tmp/old/a.txt"]);
    expect(listed.blocked).toEqual({
      count: 1,
      items: [{ path: "old/f\uFFFDrias.txt", reason: "name" }],
      whole: false,
    });
  });

  it("names what the browser cannot read when the drop tells no path", async () => {
    const listed = await listFilesFromOsDropSnapshot(snapshotOsFileDrop(oldFolderDrop()));
    expect(listed.files.map((file) => file.relativePath)).toEqual(["old/a.txt"]);
    expect(listed.blocked).toEqual({
      count: 1,
      items: [{ path: "old/f\uFFFDrias.txt", reason: "name" }],
      whole: false,
    });
  });

  it("knows when nothing of the drop can be imported", async () => {
    vi.stubGlobal("window", {
      upriv: {
        statDroppedPaths: async () => ({
          files: [],
          blocked: [{ path: "link", reason: "link" }],
          blockedCount: 1,
        }),
      },
    });
    const transfer = {
      items: [],
      files: [],
      getData: (type: string) => (type === "text/uri-list" ? "file:///tmp/link" : ""),
    } as unknown as DataTransfer;
    const listed = await listFilesFromOsDropSnapshot(snapshotOsFileDrop(dragEvent(transfer)));
    expect(listed.files).toEqual([]);
    expect(listed.blocked).toEqual({
      count: 1,
      items: [{ path: "link", reason: "link" }],
      whole: true,
    });
  });
});
