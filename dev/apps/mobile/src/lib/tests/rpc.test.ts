import { beforeEach, describe, expect, it, vi } from "vitest";
import { RpcError, createDefaultAppSettings, type CreateVaultInput } from "@upriv/shared";

const native = {
  invoke: vi.fn<(method: string, paramsJson: string) => Promise<string>>(),
};

vi.mock("upriv-core", () => ({
  getUprivCoreNative: () => native,
}));

describe("mobile rpc parser guards", () => {
  beforeEach(() => {
    native.invoke.mockReset();
  });

  it("parses app_settings_get envelope", async () => {
    native.invoke.mockResolvedValueOnce(
      JSON.stringify({
        ok: true,
        result: { settings: createDefaultAppSettings(), rootPath: "/tmp/root", onDisk: true },
      }),
    );
    const { rpcAppSettingsGet } = await import("../rpc");
    const result = await rpcAppSettingsGet();
    expect(result.rootPath).toBe("/tmp/root");
    expect(result.onDisk).toBe(true);
  });

  it("throws RpcError for malformed envelopes", async () => {
    native.invoke.mockResolvedValueOnce(JSON.stringify({ ok: true, result: "bad-shape" }));
    const { rpcAppSettingsGet } = await import("../rpc");
    await expect(rpcAppSettingsGet()).rejects.toBeInstanceOf(RpcError);
  });

  it("unwraps rpc wire errors from invoke envelope", async () => {
    native.invoke.mockResolvedValueOnce(
      JSON.stringify({
        ok: false,
        error: { code: "data_folder_not_found", message: "missing" },
      }),
    );
    const { nativeInvokeRaw } = await import("../rpc");
    await expect(nativeInvokeRaw("data_folder_resolve")).rejects.toMatchObject({
      code: "data_folder_not_found",
      message: "missing",
    });
  });
});

describe("folder lists on a phone", () => {
  beforeEach(() => {
    native.invoke.mockReset();
  });

  it("sends only what changed in the lists, and reads what the save left", async () => {
    native.invoke.mockResolvedValueOnce(
      JSON.stringify({
        ok: true,
        result: {
          wrote: true,
          unchangedVaults: ["notes"],
          unchangedNames: [{ path: "content://tree/a", reason: "missing" }],
        },
      }),
    );
    const settings = createDefaultAppSettings();
    const lists = {
      unlockedFolders: { groups: {} },
      backupFolders: { groups: { ["a".repeat(32)]: { order: ["default" as const] } } },
    };
    const { rpcAppSettingsSave } = await import("../rpc");

    await expect(rpcAppSettingsSave(settings, lists)).resolves.toEqual({
      wrote: true,
      unchangedVaults: ["notes"],
      unchangedNames: [{ path: "content://tree/a", reason: "missing" }],
    });
    const [method, params] = native.invoke.mock.calls[0];
    expect(method).toBe("app_settings_save");
    expect(JSON.parse(params).lists).toEqual(lists);
  });

  it("names the data folder to open only when the person asked for one", async () => {
    const applied = {
      rootPath: "/upriv-saf-root",
      source: "row",
      switched: true,
      firstAway: null,
      ended: [],
    };
    native.invoke.mockResolvedValue(JSON.stringify({ ok: true, result: applied }));
    const request = { changes: { groups: {} }, initialSettings: { locale: "en" } };
    const { rpcDataFolderApply } = await import("../rpc");

    await rpcDataFolderApply(request);
    await rpcDataFolderApply({ ...request, open: "default" });
    const sent = native.invoke.mock.calls.map(([method, params]) => [method, JSON.parse(params)]);
    expect(sent).toEqual([
      ["data_folder_apply", request],
      ["data_folder_apply", { ...request, open: "default" }],
    ]);
  });

  it("sends the mode, the outside backups choice, Delete now, and the job with a delete", async () => {
    native.invoke.mockResolvedValueOnce(
      JSON.stringify({ ok: true, result: { outside: "kept", folders: ["/sd/backups"] } }),
    );
    const { rpcVaultDelete } = await import("../rpc");

    await expect(
      rpcVaultDelete("notes", { mode: "all", outsideBackups: false, now: true, job: "job-1" }),
    ).resolves.toEqual({ outside: "kept", folder: "/sd/backups" });
    expect(native.invoke).toHaveBeenCalledWith(
      "vault_delete",
      JSON.stringify({ id: "notes", mode: "all", outsideBackups: false, now: true, job: "job-1" }),
    );
  });

  it("sends the keys, Delete now, and the job with a delete of backups: core reads the mode", async () => {
    native.invoke.mockResolvedValueOnce(
      JSON.stringify({ ok: true, result: { removed: 1, keptFolders: ["f2"] } }),
    );
    const { rpcBackupDelete } = await import("../rpc");

    await expect(
      rpcBackupDelete("notes", {
        keys: ["data/rotating/a.zip", "f2/rotating/b.zip"],
        now: false,
        job: "job-2",
      }),
    ).resolves.toEqual({ removed: 1, keptFolders: ["f2"] });
    expect(native.invoke).toHaveBeenCalledWith(
      "backup_delete",
      JSON.stringify({
        id: "notes",
        keys: ["data/rotating/a.zip", "f2/rotating/b.zip"],
        now: false,
        job: "job-2",
      }),
    );
  });

  it("tells a running delete to finish now, and reads whether core took it", async () => {
    native.invoke.mockResolvedValueOnce(JSON.stringify({ ok: true, result: { hurried: true } }));
    native.invoke.mockResolvedValueOnce(JSON.stringify({ ok: true, result: { hurried: false } }));
    const { rpcJobHurry } = await import("../rpc");

    await expect(rpcJobHurry("job-1")).resolves.toBe(true);
    await expect(rpcJobHurry("job-1")).resolves.toBe(false);
    expect(native.invoke).toHaveBeenCalledWith("job_hurry", JSON.stringify({ job: "job-1" }));
  });
});

describe("data folder export rpc", () => {
  beforeEach(() => {
    native.invoke.mockReset();
  });

  it("sends the folder, the zip name, and the job, and reads the written zip", async () => {
    native.invoke.mockResolvedValueOnce(
      JSON.stringify({
        ok: true,
        result: { path: "/upriv-saf-tree/picked/phone-copy.zip", size: 2048 },
      }),
    );
    const { rpcDataFolderExport } = await import("../rpc");
    await expect(
      rpcDataFolderExport(
        2,
        "/upriv-saf-tree/picked",
        "phone-copy",
        { backups: "none", logs: true },
        "job-1",
      ),
    ).resolves.toEqual({
      path: "/upriv-saf-tree/picked/phone-copy.zip",
      size: 2048,
    });
    expect(native.invoke).toHaveBeenCalledWith(
      "data_folder_export",
      JSON.stringify({
        row: 2,
        destDir: "/upriv-saf-tree/picked",
        name: "phone-copy",
        includeBackups: "none",
        includeLogs: true,
        job: "job-1",
      }),
    );
  });

  it("refuses an answer without the written zip", async () => {
    native.invoke.mockResolvedValueOnce(JSON.stringify({ ok: true, result: { size: 1 } }));
    const { rpcDataFolderExport } = await import("../rpc");
    await expect(
      rpcDataFolderExport(
        null,
        "/upriv-saf-tree/picked",
        "phone-copy",
        { backups: "none" as const, logs: false },
        "job-1",
      ),
    ).rejects.toBeInstanceOf(RpcError);
  });
});

describe("job rpc", () => {
  beforeEach(() => {
    native.invoke.mockReset();
  });

  it("reads progress and its step only while the job runs", async () => {
    native.invoke
      .mockResolvedValueOnce(
        JSON.stringify({
          ok: true,
          result: {
            running: true,
            bytesDone: 5,
            bytesTotal: 50,
            stoppable: false,
            step: "rewriting_files",
          },
        }),
      )
      .mockResolvedValueOnce(
        JSON.stringify({ ok: true, result: { running: false, bytesDone: 0, bytesTotal: 0 } }),
      );
    const { rpcJobStatus } = await import("../rpc");
    await expect(rpcJobStatus("job-1")).resolves.toEqual({
      bytesDone: 5,
      bytesTotal: 50,
      stoppable: false,
      step: "rewriting_files",
    });
    await expect(rpcJobStatus("job-1")).resolves.toBeNull();
    expect(native.invoke).toHaveBeenCalledWith("job_status", JSON.stringify({ job: "job-1" }));
  });

  it("stops only the backup of the job it names, and says whether one was running", async () => {
    native.invoke
      .mockResolvedValueOnce(JSON.stringify({ ok: true, result: { stopping: true } }))
      .mockResolvedValueOnce(JSON.stringify({ ok: true, result: { stopping: false } }));
    const { rpcJobSkipBackup } = await import("../rpc");
    await expect(rpcJobSkipBackup("job-1")).resolves.toBe(true);
    await expect(rpcJobSkipBackup("job-1")).resolves.toBe(false);
    expect(native.invoke).toHaveBeenCalledWith("job_skip_backup", JSON.stringify({ job: "job-1" }));
  });

  it("stops the job it names, saying who asked", async () => {
    native.invoke.mockResolvedValueOnce(JSON.stringify({ ok: true, result: { running: true } }));
    const { rpcJobStop } = await import("../rpc");
    await expect(rpcJobStop("job-1", "user")).resolves.toBeUndefined();
    expect(native.invoke).toHaveBeenCalledWith(
      "job_stop",
      JSON.stringify({ job: "job-1", by: "user" }),
    );
  });

  it("sends the folder and the job with a vault export, and the job with a save", async () => {
    native.invoke
      .mockResolvedValueOnce(
        JSON.stringify({
          ok: true,
          result: { path: "/upriv-saf-tree/picked/Notes.zip", size: 10, unreadable: [] },
        }),
      )
      .mockResolvedValueOnce(
        JSON.stringify({
          ok: true,
          result: {
            backup: {
              key: "data/saves/20260101000000-notes.zip",
              stamp: "20260101000000",
              fileName: "20260101000000-notes.zip",
              createdAt: "2026-01-01T00:00:00Z",
              sizeBytes: 10,
              saved: true,
            },
            switched: null,
          },
        }),
      );
    const { rpcBackupWrite, rpcVaultExportToFolder } = await import("../rpc");
    await expect(
      rpcVaultExportToFolder("notes", { format: "store_zip" }, "/upriv-saf-tree/picked", "job-2"),
    ).resolves.toEqual({ path: "/upriv-saf-tree/picked/Notes.zip", size: 10, unreadable: [] });
    await rpcBackupWrite("notes", "job-3");
    expect(JSON.parse(native.invoke.mock.calls[0][1] as string)).toMatchObject({
      id: "notes",
      destDir: "/upriv-saf-tree/picked",
      job: "job-2",
    });
    expect(native.invoke).toHaveBeenNthCalledWith(
      2,
      "backup_write",
      JSON.stringify({ id: "notes", job: "job-3" }),
    );
  });

  it("sends a backup export's folder and job with its backups", async () => {
    native.invoke.mockResolvedValueOnce(
      JSON.stringify({
        ok: true,
        result: { path: "/upriv-saf-tree/picked/notes-backups.zip", size: 10, partsDamaged: 2 },
      }),
    );
    const { rpcBackupExport } = await import("../rpc");
    await expect(
      rpcBackupExport(
        "notes",
        ["data/rotating/a.zip", "data/saves/b.zip"],
        "/upriv-saf-tree/picked",
        "job-4",
      ),
    ).resolves.toEqual({
      path: "/upriv-saf-tree/picked/notes-backups.zip",
      size: 10,
      partsDamaged: 2,
    });
    expect(native.invoke).toHaveBeenCalledWith(
      "backup_export",
      JSON.stringify({
        id: "notes",
        keys: ["data/rotating/a.zip", "data/saves/b.zip"],
        destDir: "/upriv-saf-tree/picked",
        job: "job-4",
      }),
    );
  });

  it("refuses a backup export answer without a path", async () => {
    native.invoke.mockResolvedValueOnce(JSON.stringify({ ok: true, result: { size: 10 } }));
    const { rpcBackupExport } = await import("../rpc");
    await expect(
      rpcBackupExport("notes", ["a.zip"], "/upriv-saf-tree/picked", "job-5"),
    ).rejects.toThrow("backup_export: expected path+size");
  });
});

describe("storage rpc", () => {
  beforeEach(() => {
    native.invoke.mockReset();
  });

  it("reads an open's storage reset, and none when the open sends none", async () => {
    native.invoke
      .mockResolvedValueOnce(
        JSON.stringify({ ok: true, result: { switched: null, storageReset: "unsaved" } }),
      )
      .mockResolvedValueOnce(JSON.stringify({ ok: true, result: { switched: null } }));
    const { rpcVaultOpen } = await import("../rpc");

    await expect(rpcVaultOpen("notes", "pw", "job-1")).resolves.toEqual({
      switched: null,
      storageReset: "unsaved",
      importKept: false,
      blobsReturned: 0,
      unlockedFolderConfirm: null,
    });
    await expect(rpcVaultOpen("notes", "pw", "job-2")).resolves.toEqual({
      switched: null,
      storageReset: null,
      importKept: false,
      blobsReturned: 0,
      unlockedFolderConfirm: null,
    });
  });

  it("asks where an unlock in a mode puts the files, and refuses an answer without an outcome", async () => {
    native.invoke
      .mockResolvedValueOnce(
        JSON.stringify({
          ok: true,
          result: {
            outcome: "folder",
            path: "/upriv-saf-tree/k/upriv-unlocked/Notes",
            switched: null,
          },
        }),
      )
      .mockResolvedValueOnce(JSON.stringify({ ok: true, result: {} }));
    const { rpcVaultUnlockedDestination } = await import("../rpc");

    await expect(rpcVaultUnlockedDestination("notes", "plain_text")).resolves.toMatchObject({
      outcome: "folder",
      path: "/upriv-saf-tree/k/upriv-unlocked/Notes",
    });
    const [method, params] = native.invoke.mock.calls[0];
    expect(method).toBe("vault_unlocked_destination");
    expect(JSON.parse(params)).toEqual({ id: "notes", mode: "plain_text" });
    await expect(rpcVaultUnlockedDestination("notes", "plain_text")).rejects.toBeInstanceOf(
      RpcError,
    );
  });

  it("sends the password, both storage fields, and the job with a Storage change", async () => {
    const storage = { mode: "plain_text" as const, plain_files: "whole" as const };
    native.invoke.mockResolvedValueOnce(JSON.stringify({ ok: true, result: { storage } }));
    const { rpcVaultChangeStorage } = await import("../rpc");

    await expect(rpcVaultChangeStorage("notes", "pw", storage, "job-3")).resolves.toEqual({
      storage,
    });
    const [method, params] = native.invoke.mock.calls[0];
    expect(method).toBe("vault_change_storage");
    expect(JSON.parse(params)).toEqual({
      id: "notes",
      password: "pw",
      mode: "plain_text",
      plainFiles: "whole",
      job: "job-3",
    });
  });

  it("refuses a Storage change answer without a known value", async () => {
    native.invoke.mockResolvedValueOnce(
      JSON.stringify({ ok: true, result: { storage: { mode: "sealed", plain_files: "chosen" } } }),
    );
    const { rpcVaultChangeStorage } = await import("../rpc");
    await expect(
      rpcVaultChangeStorage("notes", "pw", { mode: "encrypted", plain_files: "chosen" }, "job-4"),
    ).rejects.toThrow("vault_change_storage: expected the stored value");
  });
});

describe("new vault import rpcs", () => {
  beforeEach(() => {
    native.invoke.mockReset();
  });

  const vault = {
    id: "notes",
    displayName: "Notes",
    session: null,
    storageMode: "encrypted",
    order: 1,
    lastAccessedWhen: "—",
    lastAccessedAt: "2026-12-01T10:00:00.000Z",
    hidden: false,
  };

  it("sends an archive with every answer the person gave, and reads how it ended", async () => {
    native.invoke.mockResolvedValueOnce(
      JSON.stringify({
        ok: true,
        result: {
          vault,
          leftOut: 1,
          unreadable: { count: 1, items: [{ path: "a.txt", reason: "damaged" }] },
        },
      }),
    );
    const { rpcVaultImportFilesZip } = await import("../rpc");
    const input = {
      password: "pw",
      importPackage: { kind: "files_zip", archivePath: "/cache/a.zip", leaveOut: true },
    } as unknown as CreateVaultInput;
    const created = await rpcVaultImportFilesZip(input, "job-6");
    const [method, params] = native.invoke.mock.calls[0];
    expect(method).toBe("vault_import_files_zip");
    expect(JSON.parse(params)).toEqual({
      password: "pw",
      archivePath: "/cache/a.zip",
      leaveOut: true,
      allowLarge: false,
      job: "job-6",
    });
    expect(created).toMatchObject({
      vault: { id: "notes" },
      leftOut: 1,
      unreadable: { count: 1, items: [{ path: "a.txt", reason: "damaged" }] },
      partsDamaged: 0,
      removed: false,
    });
  });

  it("copies a vault from where it was picked, and reads what did not come whole", async () => {
    native.invoke.mockResolvedValueOnce(
      JSON.stringify({ ok: true, result: { vault, partsDamaged: 2, backupsLeftOut: 1 } }),
    );
    const { rpcVaultImportStore } = await import("../rpc");
    const input = {
      importPackage: {
        kind: "store",
        archivePath: "/upriv-saf-tree/3f2a",
        name: "Notes",
        keepBackups: true,
      },
    } as unknown as CreateVaultInput;
    const created = await rpcVaultImportStore(input, "job-7");
    const [method, params] = native.invoke.mock.calls[0];
    expect(method).toBe("vault_import_store");
    expect(JSON.parse(params)).toEqual({
      archivePath: "/upriv-saf-tree/3f2a",
      name: "Notes",
      keepBackups: true,
      job: "job-7",
    });
    expect(created).toMatchObject({ partsDamaged: 2, backupsLeftOut: 1 });
  });

  it("reads what a look found, and nothing for a wrong .7z password", async () => {
    const { rpcVaultImportProbe } = await import("../rpc");
    const probe = {
      kind: "seven_zip",
      archivePath: "/cache/a.7z",
      archivePassword: "",
      job: "job-8",
    } as const;
    native.invoke.mockResolvedValueOnce(
      JSON.stringify({ ok: true, result: { ok: true, kind: "seven_zip", vaultName: "Notes" } }),
    );
    await expect(rpcVaultImportProbe(probe)).resolves.toMatchObject({
      layout: "files",
      vaultName: "Notes",
    });
    expect(native.invoke).toHaveBeenCalledWith("vault_import_probe", JSON.stringify(probe));
    native.invoke.mockResolvedValueOnce(JSON.stringify({ ok: true, result: { ok: false } }));
    await expect(rpcVaultImportProbe(probe)).resolves.toBeNull();
  });
});

describe("import into a vault rpc", () => {
  beforeEach(() => {
    native.invoke.mockReset();
  });

  const input = {
    password: "secret",
    items: [
      { path: "content://camera", name: "Camera", kind: "folder" as const },
      { path: "content://cloud/9", name: "Trip.pdf", kind: "file" as const },
    ],
    leaveOut: false,
    backup: true,
  };
  const paths = ["/upriv-saf-tree/k1", "/upriv-saf-tree/k2"];

  it("sends where each item is read with its picker's name as one job, and reads where they landed", async () => {
    native.invoke.mockResolvedValueOnce(
      JSON.stringify({
        ok: true,
        result: {
          names: ["Camera_2", "Trip.pdf"],
          imported: 3,
          leftOut: 0,
          unreadable: { count: 0, items: [] },
          stopped: false,
          close: { backupFailed: false },
        },
      }),
    );
    const { rpcVaultImportInto } = await import("../rpc");
    const result = await rpcVaultImportInto("notes", input, paths, "job-5");
    const [method, params] = native.invoke.mock.calls[0];
    expect(method).toBe("vault_import_into");
    expect(JSON.parse(params)).toEqual({
      id: "notes",
      password: "secret",
      items: [
        { path: "/upriv-saf-tree/k1", name: "Camera" },
        { path: "/upriv-saf-tree/k2", name: "Trip.pdf" },
      ],
      leaveOut: false,
      backup: true,
      job: "job-5",
    });
    expect(result).toMatchObject({ names: ["Camera_2", "Trip.pdf"], imported: 3, stopped: false });
  });

  it("refuses an answer that is not one", async () => {
    native.invoke.mockResolvedValueOnce(JSON.stringify({ ok: true, result: "done" }));
    const { rpcVaultImportInto } = await import("../rpc");
    await expect(rpcVaultImportInto("notes", input, paths, "job-5")).rejects.toBeInstanceOf(
      RpcError,
    );
  });
});

describe("password generation and sensitive clipboard RPCs", () => {
  beforeEach(() => {
    native.invoke.mockReset();
  });

  it("parses password_generate and rejects empty or malformed payloads with RpcError", async () => {
    native.invoke.mockResolvedValueOnce(
      JSON.stringify({ ok: true, result: { password: "Ab3!Cd4@Ef5#Gh6$Jk" } }),
    );
    const { rpcPasswordGenerate } = await import("../rpc");
    await expect(rpcPasswordGenerate(18)).resolves.toBe("Ab3!Cd4@Ef5#Gh6$Jk");
    expect(native.invoke).toHaveBeenCalledWith("password_generate", JSON.stringify({ length: 18 }));

    native.invoke.mockResolvedValueOnce(JSON.stringify({ ok: true, result: { password: "" } }));
    await expect(rpcPasswordGenerate()).rejects.toBeInstanceOf(RpcError);
  });

  it("forwards clipboard_write_sensitive and reads clipboard_check_expired boolean", async () => {
    native.invoke.mockResolvedValueOnce(JSON.stringify({ ok: true, result: null }));
    native.invoke.mockResolvedValueOnce(JSON.stringify({ ok: true, result: { cleared: true } }));
    const { rpcClipboardCheckExpired, rpcClipboardWriteSensitive } = await import("../rpc");

    await expect(rpcClipboardWriteSensitive("secret-pw")).resolves.toBeUndefined();
    expect(native.invoke).toHaveBeenNthCalledWith(
      1,
      "clipboard_write_sensitive",
      JSON.stringify({ text: "secret-pw" }),
    );
    await expect(rpcClipboardCheckExpired()).resolves.toBe(true);
    expect(native.invoke).toHaveBeenNthCalledWith(2, "clipboard_check_expired", "{}");
  });
});
