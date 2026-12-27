import { describe, expect, it } from "vitest";
import { RpcError } from "../../core-rpc/errors";
import { VAULT_ERROR_CODES } from "../../vault/errors/codes";
import { editorText } from "../lineEndings";
import { FileNotTextError, FilePreviewTooLargeError } from "../previewErrors";
import {
  draftSaveErrorText,
  draftSaveToastKey,
  MAX_DRAFT_SAVE_PASSES,
  saveDirtyVaultDrafts,
  saveDraft,
} from "../saveDirtyDrafts";
import { vaultWorkspaceReducer } from "../workspaceReducer";
import { createDefaultWorkspaceState, type VaultWorkspaceState } from "../workspaceTypes";

/** Vaults whose files and workspaces answer as the app's do. */
function vaults(files: Record<string, Record<string, string | Error>>) {
  const workspaces: Record<string, VaultWorkspaceState> = {};
  for (const id of Object.keys(files)) workspaces[id] = createDefaultWorkspaceState();
  const written: string[] = [];
  const world = {
    files,
    workspaces,
    written,
    cancelled: false,
    /** Runs while a write is on its way. */
    duringWrite: (_vaultId: string, _path: string): void => undefined,
    type(vaultId: string, path: string, text: string) {
      const stored = files[vaultId]![path];
      workspaces[vaultId] = vaultWorkspaceReducer(workspaces[vaultId]!, {
        type: "set_editor_draft",
        path,
        content: text,
        base: typeof stored === "string" ? editorText(stored) : "",
      });
    },
    saver: {
      readFile: async (vaultId: string, path: string) => {
        const stored = files[vaultId]![path];
        if (stored instanceof Error) throw stored;
        return stored === undefined ? null : { content: stored, language: "markdown" as const };
      },
      writeFile: async (vaultId: string, path: string, content: string) => {
        files[vaultId]![path] = content;
        written.push(`${vaultId}:${path}:${content}`);
        world.duringWrite(vaultId, path);
      },
      workspaceOf: (vaultId: string) => workspaces[vaultId] ?? null,
      markSaved: (vaultId: string, path: string, content: string) => {
        workspaces[vaultId] = vaultWorkspaceReducer(workspaces[vaultId]!, {
          type: "mark_saved",
          path,
          content,
        });
      },
      isCancelled: () => world.cancelled,
    },
  };
  return world;
}

describe("saveDraft", () => {
  it("writes the draft over the text it began from", async () => {
    const world = vaults({ notes: { "/a.md": "one" } });
    world.type("notes", "/a.md", "two");

    expect(await saveDraft(world.saver, "notes", "/a.md")).toBe("saved");
    expect(world.files.notes!["/a.md"]).toBe("two");
    expect(world.workspaces.notes!.dirtyPaths).toEqual([]);
  });

  it("keeps the line ending of the file", async () => {
    const world = vaults({ notes: { "/w.txt": "a\r\nb\r\n", "/m.txt": "a\rb\r" } });
    world.type("notes", "/w.txt", "a\nb\nc\n");
    world.type("notes", "/m.txt", "a\nb\nc\n");

    expect(await saveDraft(world.saver, "notes", "/w.txt")).toBe("saved");
    expect(await saveDraft(world.saver, "notes", "/m.txt")).toBe("saved");
    expect(world.files.notes).toEqual({ "/w.txt": "a\r\nb\r\nc\r\n", "/m.txt": "a\rb\rc\r" });
  });

  it("leaves a file another app wrote since the draft began", async () => {
    const world = vaults({ notes: { "/a.md": "one" } });
    world.type("notes", "/a.md", "mine");
    world.files.notes!["/a.md"] = "theirs";

    expect(await saveDraft(world.saver, "notes", "/a.md")).toBe("changed");
    expect(world.files.notes!["/a.md"]).toBe("theirs");
    expect(world.workspaces.notes!.dirtyPaths).toEqual(["/a.md"]);

    expect(await saveDraft(world.saver, "notes", "/a.md", true)).toBe("saved");
    expect(world.files.notes!["/a.md"]).toBe("mine");
  });

  it("leaves a file that is no text the editor can show", async () => {
    for (const error of [new FileNotTextError(), new FilePreviewTooLargeError()]) {
      const world = vaults({ notes: { "/a.md": "one" } });
      world.type("notes", "/a.md", "mine");
      world.files.notes!["/a.md"] = error;
      expect(await saveDraft(world.saver, "notes", "/a.md")).toBe("changed");
      expect(world.written).toEqual([]);
    }
  });

  it("writes nothing over a file that does not read", async () => {
    const world = vaults({ notes: { "/a.md": "one" } });
    world.type("notes", "/a.md", "mine");
    world.files.notes!["/a.md"] = new Error("disk");

    expect(await saveDraft(world.saver, "notes", "/a.md", true)).toBe("unread");
    expect(world.written).toEqual([]);
  });

  it("leaves a text over what one save writes in its tab, and says why", async () => {
    const world = vaults({ notes: { "/a.md": "one" } });
    world.type("notes", "/a.md", "mine");
    const refusing = (code: string) => ({
      ...world.saver,
      writeFile: () => Promise.reject(new RpcError(code, "refused")),
    });
    const tooLarge = refusing(VAULT_ERROR_CODES.FILE_TOO_LARGE);
    expect(await saveDraft(tooLarge, "notes", "/a.md")).toBe("too_large");
    expect(await saveDraft(refusing("io_error"), "notes", "/a.md")).toBe("failed");
    expect(world.workspaces.notes!.dirtyPaths).toEqual(["/a.md"]);

    expect(draftSaveToastKey("too_large")).toBe("error.vault_file_too_large");
    expect(draftSaveToastKey("unread")).toBe("modal.file_manager.toast.read_failed");
    expect(draftSaveToastKey("failed")).toBe("modal.file_manager.toast.save_failed");
  });

  it("writes a file deleted while it was edited, and skips one that already holds the draft", async () => {
    const world = vaults({ notes: { "/gone.md": "one", "/same.md": "one" } });
    world.type("notes", "/gone.md", "mine");
    world.type("notes", "/same.md", "both");
    delete world.files.notes!["/gone.md"];
    world.files.notes!["/same.md"] = "both";

    expect(await saveDraft(world.saver, "notes", "/gone.md")).toBe("saved");
    expect(await saveDraft(world.saver, "notes", "/same.md")).toBe("saved");
    expect(world.written).toEqual(["notes:/gone.md:mine"]);
    expect(world.workspaces.notes!.dirtyPaths).toEqual([]);
  });

  it("stores what was typed during the write", async () => {
    const world = vaults({ notes: { "/a.md": "" } });
    world.type("notes", "/a.md", "a");
    world.duringWrite = () => {
      if (world.written.length === 1) world.type("notes", "/a.md", "ab");
    };

    expect(await saveDraft(world.saver, "notes", "/a.md")).toBe("saved");
    expect(world.written).toEqual(["notes:/a.md:a", "notes:/a.md:ab"]);
    expect(world.workspaces.notes!.dirtyPaths).toEqual([]);
  });

  it("asks again about a version written after the answer", async () => {
    const world = vaults({ notes: { "/a.md": "one" } });
    world.type("notes", "/a.md", "mine");
    world.files.notes!["/a.md"] = "theirs";
    world.duringWrite = () => {
      world.type("notes", "/a.md", "mine and more");
      world.files.notes!["/a.md"] = "theirs again";
    };

    expect(await saveDraft(world.saver, "notes", "/a.md", true)).toBe("changed");
    expect(world.files.notes!["/a.md"]).toBe("theirs again");
  });

  it("fails when the text keeps changing past the pass limit", async () => {
    const world = vaults({ notes: { "/a.md": "" } });
    let text = "a";
    world.type("notes", "/a.md", text);
    world.duringWrite = () => {
      text += "x";
      world.type("notes", "/a.md", text);
    };

    expect(await saveDraft(world.saver, "notes", "/a.md")).toBe("failed");
    expect(world.written).toHaveLength(MAX_DRAFT_SAVE_PASSES);
  });
});

describe("draftSaveErrorText", () => {
  it.each([
    ["changed", "modal.file_manager.changed.before_lock"],
    ["unread", "modal.file_manager.unsaved.unread"],
    ["failed", "modal.file_manager.unsaved.failed"],
  ] as const)("names the file of a draft that is %s", (status, key) => {
    const text = draftSaveErrorText(
      { status, vaultId: "notes", path: "/docs/a.md" },
      (asked, params) => `${asked} ${params?.name}`,
    );
    expect(text).toBe(`${key} a.md`);
  });
});

describe("saveDirtyVaultDrafts", () => {
  it("writes every draft of the vaults once", async () => {
    const world = vaults({ notes: { "/a.md": "" }, work: { "/b.md": "" }, other: { "/c.md": "" } });
    world.type("notes", "/a.md", "a");
    world.type("work", "/b.md", "b");
    world.type("other", "/c.md", "c");

    expect(await saveDirtyVaultDrafts(world.saver, ["notes", "work"])).toEqual({ status: "saved" });
    expect(world.written).toEqual(["notes:/a.md:a", "work:/b.md:b"]);
  });

  it("writes a draft typed into while another file was being written", async () => {
    const world = vaults({ notes: { "/a.md": "", "/b.md": "" } });
    world.type("notes", "/a.md", "a");
    world.type("notes", "/b.md", "b");
    world.duringWrite = (_vaultId, path) => {
      if (path === "/b.md" && world.written.length === 2) world.type("notes", "/a.md", "aa");
    };

    expect(await saveDirtyVaultDrafts(world.saver, ["notes"])).toEqual({ status: "saved" });
    expect(world.files.notes).toEqual({ "/a.md": "aa", "/b.md": "b" });
  });

  it("stops at the first file that does not save, and names it", async () => {
    const world = vaults({ notes: { "/a.md": "" }, work: { "/b.md": "" } });
    world.type("notes", "/a.md", "a");
    world.type("work", "/b.md", "b");
    world.files.notes!["/a.md"] = "theirs";

    expect(await saveDirtyVaultDrafts(world.saver, ["notes", "work"])).toEqual({
      status: "changed",
      vaultId: "notes",
      path: "/a.md",
    });
    expect(world.written).toEqual([]);
  });

  it("writes nothing more once it is cancelled", async () => {
    const world = vaults({ notes: { "/a.md": "", "/b.md": "" } });
    world.type("notes", "/a.md", "a");
    world.type("notes", "/b.md", "b");
    world.duringWrite = () => {
      world.cancelled = true;
    };

    expect(await saveDirtyVaultDrafts(world.saver, ["notes"])).toEqual({ status: "cancelled" });
    expect(world.written).toEqual(["notes:/a.md:a"]);
  });
});
