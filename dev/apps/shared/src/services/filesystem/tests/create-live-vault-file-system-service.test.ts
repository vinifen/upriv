import { describe, expect, it, vi } from "vitest";
import {
  CLIPBOARD_UNAVAILABLE,
  DATA_FOLDER_ERROR_CODES,
  FileNotTextError,
  FilePreviewTooLargeError,
  RpcError,
  VAULT_ERROR_CODES,
  type OsFolderAnswer,
} from "../../../domain";
import {
  createLiveVaultFileSystemService,
  VAULT_FS_INLINE_CHUNK_BYTES,
  VAULT_FS_PREVIEW_MAX_BYTES,
  VAULT_FS_TEXT_MAX_BYTES,
  type LiveVaultFileSystemRpc,
} from "../createLiveVaultFileSystemService";

function bytesToB64(bytes: Uint8Array): string {
  const chunk = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...Array.from(bytes.subarray(i, i + chunk)));
  }
  return btoa(binary);
}

function rpcStub(overrides: Partial<LiveVaultFileSystemRpc> = {}): LiveVaultFileSystemRpc {
  return {
    list: async () => ({ revision: 1, problems: 0, folders: [] }),
    search: async () => ({ revision: 1, tree: { name: "", type: "folder", children: [] } }),
    problems: async () => ({ revision: 1, files: [] }),
    stat: async () => ({ revision: 1, entries: [] }),
    revision: async () => 1,
    previewFits: async () => ({ fits: true, size: 0, stamp: "" }),
    read: async () => ({ contentB64: "" }),
    readRange: async () => ({ contentB64: "" }),
    write: async () => 1,
    writeRange: async () => 1,
    importOsFile: async (_id, _parent, name) => ({ path: `/${name}`, changed: false }),
    importRoom: async () => null,
    truncate: async () => 1,
    createFile: async (_id, _parent, name) => ({ path: `/${name}`, revision: 1 }),
    createFolder: async (_id, _parent, name) => ({ path: `/${name}`, revision: 1 }),
    ensureFolder: async (_id, _parent, name) => ({ path: `/${name}`, revision: 1 }),
    delete: async () => ({ revision: 1, stopped: false }),
    rename: async () => ({ path: "/renamed", revision: 1 }),
    move: async () => ({ moved: [], revision: 1 }),
    osPath: async (): Promise<OsFolderAnswer> => ({ state: "ready", osPath: "/tmp/mount" }),
    plainSend: async () => ({ files: 0 }),
    plainUnsend: async () => ({ removed: 0, kept: 0 }),
    plainSync: async () => undefined,
    unclaimedList: async () => ({ items: [] }),
    unclaimedPutBack: async () => ({ paths: [], revision: 1 }),
    unclaimedDelete: async () => ({ revision: 1, stopped: false }),
    clipboardWrite: async () => undefined,
    ...overrides,
  };
}

describe("createLiveVaultFileSystemService", () => {
  it("rejects with why a new file or folder could not be made", async () => {
    const full = new RpcError(DATA_FOLDER_ERROR_CODES.IO_ERROR, "disk full");
    const fails = async () => Promise.reject(full);
    const fs = createLiveVaultFileSystemService(
      rpcStub({ createFile: fails, createFolder: fails }),
    );
    await expect(fs.createFile("v", "/", "New.md")).rejects.toBe(full);
    await expect(fs.createFolder("v", "/", "New")).rejects.toBe(full);
  });

  it("reads files in range chunks instead of a single inline payload", async () => {
    const payload = new TextEncoder().encode("hello-range");
    const readRange = vi.fn(async (_id: string, _path: string, offset: number, len: number) => {
      const slice = payload.subarray(offset, offset + len);
      return { contentB64: bytesToB64(slice) };
    });
    const fs = createLiveVaultFileSystemService(rpcStub({ readRange }));
    const file = await fs.getFileContent("v", "/note.txt");
    expect(file?.content).toBe("hello-range");
    expect(readRange).toHaveBeenCalled();
  });

  it("joins an image's reads into one data URL", async () => {
    const payload = Uint8Array.from({ length: 10 }, (_, index) => index + 1);
    const readRange = vi.fn(async (_id: string, _path: string, offset: number, len: number) => ({
      contentB64: bytesToB64(payload.subarray(offset, offset + len)),
    }));
    const fs = createLiveVaultFileSystemService(rpcStub({ readRange }));
    const file = await fs.getFileContent("v", "/pic.png");
    expect(file).toEqual({
      language: "image",
      content: `data:image/png;base64,${bytesToB64(payload)}`,
    });
    // Whole 3-byte groups, so base64 from consecutive reads joins cleanly.
    expect(readRange.mock.calls[0][3] % 3).toBe(0);
  });

  it("joins an image spread over several reads", async () => {
    const chunk = VAULT_FS_INLINE_CHUNK_BYTES - (VAULT_FS_INLINE_CHUNK_BYTES % 3);
    const size = chunk + 7;
    const payload = Uint8Array.from({ length: size }, (_, index) => index % 251);
    const readRange = vi.fn(async (_id: string, _path: string, offset: number, len: number) => ({
      contentB64: bytesToB64(payload.subarray(offset, offset + len)),
    }));
    const fs = createLiveVaultFileSystemService(rpcStub({ readRange }));
    const file = await fs.getFileContent("v", "/pic.png");
    expect(readRange).toHaveBeenCalledTimes(2);
    expect(file?.content).toBe(`data:image/png;base64,${bytesToB64(payload)}`);
  });

  it("stops reading an image past the preview limit", async () => {
    const chunk = VAULT_FS_INLINE_CHUNK_BYTES - (VAULT_FS_INLINE_CHUNK_BYTES % 3);
    const whole = bytesToB64(new Uint8Array(chunk));
    const readRange = vi.fn(async () => ({ contentB64: whole }));
    const fs = createLiveVaultFileSystemService(rpcStub({ readRange }));
    await expect(fs.getFileContent("v", "/pic.png")).rejects.toBeInstanceOf(
      FilePreviewTooLargeError,
    );
    expect(readRange.mock.calls.length).toBeLessThanOrEqual(
      Math.ceil(VAULT_FS_PREVIEW_MAX_BYTES / chunk) + 1,
    );
  });

  it("saves a text in one write, so a failure leaves the file as it was", async () => {
    const written: string[] = [];
    const write = vi.fn(async (_id: string, _path: string, contentB64: string) => {
      written.push(contentB64);
      return 1;
    });
    const writeRange = vi.fn(async () => 1);
    const truncate = vi.fn(async () => 2);
    const fs = createLiveVaultFileSystemService(rpcStub({ write, writeRange, truncate }));
    const longest = "x".repeat(VAULT_FS_TEXT_MAX_BYTES);
    await fs.setFileContent("v", "/big.txt", longest);
    await fs.setFileContent("v", "/empty.txt", "");
    expect(written).toEqual([btoa(longest), ""]);

    // Its size is counted in bytes, not in characters.
    const over = "é".repeat(VAULT_FS_TEXT_MAX_BYTES / 2) + "x";
    await expect(fs.setFileContent("v", "/big.txt", over)).rejects.toMatchObject({
      code: VAULT_ERROR_CODES.FILE_TOO_LARGE,
    });
    expect(write).toHaveBeenCalledTimes(2);
    expect(writeRange).not.toHaveBeenCalled();
    expect(truncate).not.toHaveBeenCalled();
  });

  it("deletes the created node when import write fails", async () => {
    const created = { path: "/photo.jpg", revision: 1 };
    const createFile = vi.fn(async () => created);
    const deleteFn = vi.fn(async () => ({ revision: 2, stopped: false }));
    const fs = createLiveVaultFileSystemService(
      rpcStub({
        createFile,
        delete: deleteFn,
        write: async () => {
          throw new RpcError(VAULT_ERROR_CODES.FILE_TOO_LARGE, "too large");
        },
      }),
    );
    const source = { size: 4, slice: async () => new Uint8Array(4) };
    await expect(fs.importFileFromBytes("v", "/", "photo.jpg", source)).rejects.toMatchObject({
      code: VAULT_ERROR_CODES.FILE_TOO_LARGE,
    });
    // A discard sends no job: nothing can stop it.
    expect(deleteFn).toHaveBeenCalledWith("v", ["/photo.jpg"]);
  });

  it("tells how a delete ended: done, its overwrite stopped, refused before it began, or failed", async () => {
    const outcome = (answer: () => Promise<{ revision: number; stopped: boolean }>) => {
      const remove = vi.fn(answer);
      return {
        remove,
        ended: createLiveVaultFileSystemService(rpcStub({ delete: remove })).deletePaths(
          "v",
          ["/a.txt", "/b"],
          "job-1",
        ),
      };
    };
    const done = outcome(async () => ({ revision: 2, stopped: false }));
    await expect(done.ended).resolves.toBe("deleted");
    expect(done.remove).toHaveBeenCalledWith("v", ["/a.txt", "/b"], "job-1");
    await expect(outcome(async () => ({ revision: 2, stopped: true })).ended).resolves.toBe(
      "stopped",
    );
    await expect(
      outcome(async () => {
        throw new RpcError("job_stopped", "stopped");
      }).ended,
    ).resolves.toBe("cancelled");
    // Already gone: another delete won.
    await expect(
      outcome(async () => {
        throw new RpcError(VAULT_ERROR_CODES.PATH_NOT_FOUND, "gone");
      }).ended,
    ).resolves.toBe("deleted");
    await expect(
      outcome(async () => {
        throw new RpcError("io_error", "disk");
      }).ended,
    ).resolves.toBe("failed");
  });

  it("returns null only when the path is missing, and rethrows other read errors", async () => {
    const missing = createLiveVaultFileSystemService(
      rpcStub({
        readRange: async () => {
          throw new RpcError(VAULT_ERROR_CODES.PATH_NOT_FOUND, "missing");
        },
      }),
    );
    await expect(missing.getFileContent("v", "/gone.txt")).resolves.toBeNull();

    const failed = createLiveVaultFileSystemService(
      rpcStub({
        readRange: async () => {
          throw new RpcError(VAULT_ERROR_CODES.FILE_TOO_LARGE, "too large");
        },
      }),
    );
    await expect(failed.getFileContent("v", "/big.txt")).rejects.toMatchObject({
      code: VAULT_ERROR_CODES.FILE_TOO_LARGE,
    });
  });

  it("reads the hidden workspace snapshot that stores open tabs", async () => {
    const raw = '{"format_version":1,"open_tabs":["/a.md"]}\n';
    const readRange = vi.fn(async () => ({
      contentB64: bytesToB64(new TextEncoder().encode(raw)),
    }));
    const fs = createLiveVaultFileSystemService(rpcStub({ readRange }));
    const file = await fs.getFileContent("v", "/.upriv-workspace.json");
    expect(file?.content).toBe(raw);
    expect(readRange).toHaveBeenCalled();
  });

  it("does not load binary vault files into the editor buffer", async () => {
    const readRange = vi.fn(async () => ({ contentB64: "" }));
    const fs = createLiveVaultFileSystemService(rpcStub({ readRange }));
    const file = await fs.getFileContent("v", "/demo.wmv");
    expect(file).toEqual({ language: "binary", content: "" });
    expect(readRange).not.toHaveBeenCalled();
  });

  it("plays audio and video by range only, never whole into the editor", async () => {
    const readRange = vi.fn(async () => ({ contentB64: "" }));
    const fs = createLiveVaultFileSystemService(rpcStub({ readRange }));
    await expect(fs.getFileContent("v", "/clip.mkv")).resolves.toEqual({
      language: "video",
      content: "",
    });
    await expect(fs.getFileContent("v", "/song.flac")).resolves.toEqual({
      language: "audio",
      content: "",
    });
    expect(readRange).not.toHaveBeenCalled();
    for (const path of ["/clip.mkv", "/song.flac"]) {
      expect(fs.readsByRange("v", path)).toBe(true);
      expect(fs.isFileViewable("v", path)).toBe(true);
      expect(fs.isFileEditable("v", path)).toBe(false);
      expect(fs.isFileImage("v", path)).toBe(false);
    }
    expect(fs.readsByRange("v", "/notes.md")).toBe(false);
    expect(fs.readsByRange("v", "/pic.png")).toBe(false);
    expect(fs.readsByRange("v", "/.upriv-workspace.json")).toBe(false);
  });

  it("reads a PDF by range only, never whole into the editor", async () => {
    const readRange = vi.fn(async (_id: string, _path: string, offset: number, len: number) => ({
      contentB64: bytesToB64(new Uint8Array([offset, len % 256])),
    }));
    const fs = createLiveVaultFileSystemService(rpcStub({ readRange }));
    await expect(fs.getFileContent("v", "/manual.pdf")).resolves.toEqual({
      language: "pdf",
      content: "",
    });
    expect(readRange).not.toHaveBeenCalled();
    expect(fs.readsByRange("v", "/manual.PDF")).toBe(true);
    expect(fs.isFileViewable("v", "/manual.pdf")).toBe(true);
    expect(fs.isFileEditable("v", "/manual.pdf")).toBe(false);
    expect(fs.isFileImage("v", "/manual.pdf")).toBe(false);
    await expect(fs.readRange("v", "/manual.pdf", 7, 258)).resolves.toEqual(new Uint8Array([7, 2]));
    expect(readRange).toHaveBeenCalledWith("v", "/manual.pdf", 7, 258);
  });

  it("streams importFileFromBytes in range chunks", async () => {
    const offsets: number[] = [];
    const write = vi.fn(async () => 1);
    const writeRange = vi.fn(
      async (_id: string, _path: string, offset: number, _contentB64: string) => {
        offsets.push(offset);
        return 1;
      },
    );
    const truncate = vi.fn(async () => 2);
    const payload = new Uint8Array(VAULT_FS_INLINE_CHUNK_BYTES + 8);
    payload.fill(7);
    const fs = createLiveVaultFileSystemService(rpcStub({ write, writeRange, truncate }));
    await fs.importFileFromBytes("v", "/", "demo.mkv", {
      size: payload.byteLength,
      slice: async (start, end) => payload.subarray(start, end),
    });
    expect(payload.every((byte) => byte === 7)).toBe(true);
    expect(write).not.toHaveBeenCalled();
    expect(writeRange).toHaveBeenCalled();
    expect(truncate).toHaveBeenCalledWith("v", "/demo.mkv", payload.byteLength);
    expect(offsets[0]).toBe(0);
    expect(offsets[1]).toBe(VAULT_FS_INLINE_CHUNK_BYTES);
  });

  it("streams an unknown-size source until a short read", async () => {
    const payload = new Uint8Array(VAULT_FS_INLINE_CHUNK_BYTES + 8);
    payload.fill(3);
    const write = vi.fn(async () => 1);
    const writeRange = vi.fn(async () => 1);
    const truncate = vi.fn(async () => 2);
    const fs = createLiveVaultFileSystemService(rpcStub({ write, writeRange, truncate }));
    await fs.importFileFromBytes("v", "/", "blob.bin", {
      size: -1,
      slice: async (start, end) => payload.subarray(start, Math.min(end, payload.byteLength)),
    });
    expect(write).not.toHaveBeenCalled();
    expect(writeRange).toHaveBeenCalled();
    expect(truncate).toHaveBeenCalledWith("v", "/blob.bin", payload.byteLength);
  });

  it("imports an OS path through a single importOsFile RPC", async () => {
    const importOsFile = vi.fn(async () => ({ path: "/pack.zip", changed: true }));
    const writeRange = vi.fn(async () => 1);
    const fs = createLiveVaultFileSystemService(rpcStub({ importOsFile, writeRange }));
    await expect(
      fs.importFileFromOsPath("v", "/", "pack.zip", "/tmp/pack.zip", "/tmp", "job-1"),
    ).resolves.toEqual({ path: "/pack.zip", changed: true });
    expect(importOsFile).toHaveBeenCalledWith(
      "v",
      "/",
      "pack.zip",
      "/tmp/pack.zip",
      "/tmp",
      "job-1",
    );
    expect(writeRange).not.toHaveBeenCalled();
  });

  it("asks core for a batch's room", async () => {
    const importRoom = vi.fn(async () => 4_000);
    const fs = createLiveVaultFileSystemService(rpcStub({ importRoom }));
    const request = { bytes: 5_030, files: 3, largest: 5_000 };
    await expect(fs.importRoom(request)).resolves.toBe(4_000);
    expect(importRoom).toHaveBeenCalledWith(request);
  });

  it("stops a preview once the file is past the preview limit", async () => {
    const contentB64 = bytesToB64(new Uint8Array(VAULT_FS_INLINE_CHUNK_BYTES));
    const readRange = vi.fn(async () => ({ contentB64 }));
    const fs = createLiveVaultFileSystemService(rpcStub({ readRange }));
    await expect(fs.getFileContent("v", "/big.txt")).rejects.toBeInstanceOf(
      FilePreviewTooLargeError,
    );
    expect(readRange.mock.calls.length).toBe(
      Math.floor(VAULT_FS_PREVIEW_MAX_BYTES / VAULT_FS_INLINE_CHUNK_BYTES) + 1,
    );
  });

  it.each([
    ["Latin-1", [0x63, 0x61, 0x66, 0xe9]],
    ["UTF-16", [0xff, 0xfe, 0x61, 0x00]],
    ["UTF-16 without a mark", [0x61, 0x00, 0x62, 0x00]],
  ])("does not read %s as text", async (_name, bytes) => {
    const readRange = vi.fn(async () => ({ contentB64: bytesToB64(new Uint8Array(bytes)) }));
    const fs = createLiveVaultFileSystemService(rpcStub({ readRange }));
    await expect(fs.getFileContent("v", "/note.txt")).rejects.toThrow(FileNotTextError);
  });

  it("writes a text that is a data address as that text", async () => {
    const write = vi.fn(async () => 1);
    const fs = createLiveVaultFileSystemService(rpcStub({ write }));
    const text = "data:text/plain;base64,aGVsbG8=";
    await fs.setFileContent("v", "/note.txt", text);
    expect(write).toHaveBeenCalledWith("v", "/note.txt", btoa(text));
  });

  it("sends paths to the folder and reports the files on their way", async () => {
    const plainSend = vi.fn(async () => ({ files: 3 }));
    const fs = createLiveVaultFileSystemService(rpcStub({ plainSend }));
    await expect(fs.sendToFolder("v", ["/docs"])).resolves.toBe(3);
    expect(plainSend).toHaveBeenCalledWith("v", ["/docs"]);
  });

  it("moves several paths in one call and passes a refusal on", async () => {
    const moved = [{ from: "/a.txt", to: "/shelf/a.txt" }];
    const move = vi.fn(async () => ({ moved, revision: 3 }));
    const fs = createLiveVaultFileSystemService(rpcStub({ move }));
    await expect(fs.movePaths("v", ["/a.txt"], "/shelf")).resolves.toEqual(moved);
    expect(move).toHaveBeenCalledWith("v", ["/a.txt"], "/shelf");

    const refused = createLiveVaultFileSystemService(
      rpcStub({
        move: async () => {
          throw new RpcError(VAULT_ERROR_CODES.PATH_EXISTS, "taken");
        },
      }),
    );
    await expect(refused.movePaths("v", ["/a.txt"], "/shelf")).rejects.toMatchObject({
      code: VAULT_ERROR_CODES.PATH_EXISTS,
    });
  });

  it("removes paths from the folder and reports what stayed", async () => {
    const plainUnsend = vi.fn(async () => ({ removed: 2, kept: 1 }));
    const fs = createLiveVaultFileSystemService(rpcStub({ plainUnsend }));
    await expect(fs.removeFromFolder("v", ["/docs"])).resolves.toEqual({ removed: 2, kept: 1 });
    expect(plainUnsend).toHaveBeenCalledWith("v", ["/docs"]);
  });

  it("syncs a plain-text folder and treats VAULT_NOT_OPEN as a no-op for encrypted vaults", async () => {
    const plainSync = vi.fn(async () => undefined);
    const fs = createLiveVaultFileSystemService(rpcStub({ plainSync }));
    await expect(fs.syncPlainFolder("v")).resolves.toBeUndefined();
    expect(plainSync).toHaveBeenCalledWith("v");

    const encrypted = createLiveVaultFileSystemService(
      rpcStub({
        plainSync: async () => {
          throw new RpcError(VAULT_ERROR_CODES.VAULT_NOT_OPEN, "not plain");
        },
      }),
    );
    await expect(encrypted.syncPlainFolder("v")).resolves.toBeUndefined();

    const failed = createLiveVaultFileSystemService(
      rpcStub({
        plainSync: async () => {
          throw new RpcError(VAULT_ERROR_CODES.MOUNT_FAILED, "disk error");
        },
      }),
    );
    await expect(failed.syncPlainFolder("v")).rejects.toMatchObject({
      code: VAULT_ERROR_CODES.MOUNT_FAILED,
    });
  });

  it("lists unclaimed data and puts files back or deletes them by name", async () => {
    const unclaimedList = vi.fn(async () => ({
      items: [
        {
          name: "a.blob",
          size: 300,
          foundAt: 5,
          file: { path: "/docs/b.txt", size: 6, modifiedAt: 4, currentModifiedAt: null },
        },
        { name: "b.blob", size: 64, foundAt: 5, file: null },
        { name: 7 },
      ],
    }));
    const unclaimedPutBack = vi.fn(async () => ({ paths: ["/docs/b.txt"], revision: 3 }));
    const unclaimedDelete = vi.fn(async () => ({ revision: 4, stopped: false }));
    const fs = createLiveVaultFileSystemService(
      rpcStub({ unclaimedList, unclaimedPutBack, unclaimedDelete }),
    );

    await expect(fs.getUnclaimed("v")).resolves.toEqual([
      {
        name: "a.blob",
        size: 300,
        foundAt: 5,
        file: { path: "/docs/b.txt", size: 6, modifiedAt: 4, currentModifiedAt: null },
      },
      { name: "b.blob", size: 64, foundAt: 5, file: null },
    ]);
    await expect(fs.putBackUnclaimed("v", ["a.blob"])).resolves.toEqual({
      paths: ["/docs/b.txt"],
      revision: 3,
    });
    expect(unclaimedPutBack).toHaveBeenCalledWith("v", ["a.blob"]);
    await expect(fs.deleteUnclaimed("v", ["b.blob"], "job-1")).resolves.toEqual({
      revision: 4,
      stopped: false,
    });
    expect(unclaimedDelete).toHaveBeenCalledWith("v", ["b.blob"], "job-1");
  });

  it("asks core whether a preview fits in free RAM, weighed by how it shows", async () => {
    const previewFits = vi.fn(async () => ({ fits: false, size: 9, stamp: "sha256:ab" }));
    const fs = createLiveVaultFileSystemService(rpcStub({ previewFits }));
    await expect(fs.previewFits("v", "/big.png")).resolves.toEqual({
      fits: false,
      size: 9,
      stamp: "sha256:ab",
    });
    await fs.previewFits("v", "/book.pdf");
    await fs.previewFits("v", "/notes.md");
    await fs.previewFits("v", "/clip.mp4");
    await fs.previewFits("v", "/song.mp3");
    expect(previewFits.mock.calls).toEqual([
      ["v", "/big.png", "image"],
      ["v", "/book.pdf", "pdf"],
      ["v", "/notes.md", "text"],
      ["v", "/clip.mp4", "media"],
      ["v", "/song.mp3", "media"],
    ]);
  });

  it("reads a preview fit with a field missing as no room and no file", async () => {
    const fs = createLiveVaultFileSystemService(rpcStub({ previewFits: async () => ({}) }));
    await expect(fs.previewFits("v", "/a.pdf")).resolves.toEqual({
      fits: false,
      size: 0,
      stamp: "",
    });
  });

  it("answers where a path is in the OS", async () => {
    const osPath = vi.fn(async (): Promise<OsFolderAnswer> => ({
      state: "ready",
      osPath: "/mnt/Notes/a.txt",
    }));
    const fs = createLiveVaultFileSystemService(rpcStub({ osPath }));
    await expect(fs.osPath("v", "/a.txt")).resolves.toEqual({
      state: "ready",
      osPath: "/mnt/Notes/a.txt",
    });
    expect(osPath).toHaveBeenCalledWith("v", "/a.txt");
  });

  it("answers that a vault has no OS folder", async () => {
    const osPath = vi.fn(async (): Promise<OsFolderAnswer> => ({ state: "none" }));
    const fs = createLiveVaultFileSystemService(rpcStub({ osPath }));
    await expect(fs.osPath("v", "/")).resolves.toEqual({ state: "none" });
  });
});

describe("tree listings", () => {
  it("lists folders by path and keeps their child folders not loaded", async () => {
    const list = vi.fn(async () => ({
      revision: 4,
      problems: 2,
      folders: [
        {
          path: "/",
          name: "Notes",
          children: [
            { name: "docs", type: "folder", presence: "some", inFolder: true },
            { name: "a.md", type: "file", problem: "missing", inFolder: false },
          ],
          inFolder: true,
          presence: "some",
        },
        { path: "/gone", name: "gone", children: null },
      ],
    }));
    const fs = createLiveVaultFileSystemService(rpcStub({ list }));
    const listed = await fs.listFolders("notes", ["/", "/gone"]);
    expect(list).toHaveBeenCalledWith("notes", ["/", "/gone"]);
    expect(listed).toEqual({
      revision: 4,
      problems: 2,
      folders: [
        {
          path: "/",
          name: "Notes",
          children: [
            { name: "docs", type: "folder", inFolder: true, presence: "some" },
            { name: "a.md", type: "file", inFolder: false, problem: "missing" },
          ],
          inFolder: true,
          presence: "some",
        },
        { path: "/gone", name: "gone", children: null },
      ],
    });
  });

  it("reads a search, the problems, and what each path is", async () => {
    const fs = createLiveVaultFileSystemService(
      rpcStub({
        search: async () => ({
          revision: 2,
          tree: { name: "Notes", type: "folder", children: [{ name: "x.md", type: "file" }] },
          truncated: true,
        }),
        problems: async () => ({ revision: 2, files: [{ path: "/x.md", problem: "damaged" }] }),
        stat: async () => ({
          revision: 2,
          entries: [
            { path: "/x.md", type: "file" },
            { path: "/gone", type: null },
          ],
        }),
      }),
    );
    expect(await fs.searchTree("notes", "x")).toEqual({
      revision: 2,
      tree: { name: "Notes", type: "folder", children: [{ name: "x.md", type: "file" }] },
      truncated: true,
    });
    expect(await fs.listProblems("notes")).toEqual([{ path: "/x.md", problem: "damaged" }]);
    expect([...(await fs.statPaths("notes", ["/x.md", "/gone"]))]).toEqual([
      ["/x.md", "file"],
      ["/gone", null],
    ]);
  });

  it("copies through core and passes its refusal on", async () => {
    const clipboardWrite = vi.fn(async (_id: string, _text: string) => undefined);
    await createLiveVaultFileSystemService(rpcStub({ clipboardWrite })).copyText("notes", "secret");
    expect(clipboardWrite).toHaveBeenCalledWith("notes", "secret");

    const none = new RpcError(CLIPBOARD_UNAVAILABLE, "no sensitive clipboard");
    const refused = createLiveVaultFileSystemService(
      rpcStub({
        clipboardWrite: async () => {
          throw none;
        },
      }),
    );
    await expect(refused.copyText("notes", "secret")).rejects.toBe(none);
  });
});

describe("temporary file bytes", () => {
  it.each(["hello", "\xff"])(
    "wipes the input after decoding, including invalid UTF-8 (%s)",
    async (binary) => {
      const fs = createLiveVaultFileSystemService(
        rpcStub({
          readRange: async () => ({ contentB64: btoa(binary) }),
        }),
      );
      const decode = vi.spyOn(TextDecoder.prototype, "decode");
      try {
        const result = fs.getFileContent("v", "/note.txt");
        if (binary === "hello") await expect(result).resolves.toMatchObject({ content: binary });
        else await expect(result).rejects.toThrow(FileNotTextError);
        expect(decode.mock.calls[0][0]).toEqual(new Uint8Array(binary.length));
      } finally {
        decode.mockRestore();
      }
    },
  );

  it.each([false, true])("wipes encoded editor bytes after write (failure: %s)", async (fail) => {
    const fs = createLiveVaultFileSystemService(
      rpcStub({
        write: async (_id, _path, content) => {
          expect(atob(content)).toBe("hello");
          if (fail) throw new Error("cancelled");
          return 1;
        },
      }),
    );
    const encode = vi.spyOn(TextEncoder.prototype, "encode");
    try {
      const result = fs.setFileContent("v", "/note.txt", "hello");
      if (fail) await expect(result).rejects.toThrow("cancelled");
      else await expect(result).resolves.toBe(1);
      expect(encode.mock.results[0].value).toEqual(new Uint8Array(5));
    } finally {
      encode.mockRestore();
    }
  });

  it("drops partial bytes on a failed second read", async () => {
    const first = btoa("x".repeat(VAULT_FS_INLINE_CHUNK_BYTES));
    const fs = createLiveVaultFileSystemService(
      rpcStub({
        readRange: async (_id, _path, offset) => {
          if (offset) throw new Error("cancelled");
          return { contentB64: first };
        },
      }),
    );
    const fill = vi.spyOn(Uint8Array.prototype, "fill");
    try {
      await expect(fs.getFileContent("v", "/note.txt")).rejects.toThrow("cancelled");
      const chunk = fill.mock.instances.find(
        (bytes) => bytes.length === VAULT_FS_INLINE_CHUNK_BYTES,
      );
      expect(chunk?.every((byte) => byte === 0)).toBe(true);
    } finally {
      fill.mockRestore();
    }
  });

  it("preserves a UTF-8 character split between two reads", async () => {
    const prefix = "a".repeat(VAULT_FS_INLINE_CHUNK_BYTES - 1);
    const fs = createLiveVaultFileSystemService(
      rpcStub({
        readRange: async (_id, _path, offset) => ({
          contentB64: btoa(offset ? "\x82\xac" : prefix + "\xe2"),
        }),
      }),
    );
    const file = await fs.getFileContent("v", "/note.txt");
    expect(file?.content === prefix + "€").toBe(true);
  });

  it("never wipes a borrowed view, including a failed import", async () => {
    const input = Uint8Array.of(1, 2, 3, 4);
    const fs = createLiveVaultFileSystemService(
      rpcStub({
        write: async () => {
          throw new Error("cancelled");
        },
      }),
    );
    await expect(
      fs.importFileFromBytes("v", "/", "test.bin", {
        size: 2,
        slice: async () => input.subarray(1, 3),
      }),
    ).rejects.toThrow("cancelled");
    expect(input).toEqual(Uint8Array.of(1, 2, 3, 4));
  });
});
