import { describe, expect, it, vi } from "vitest";
import { parseCreateEnding } from "../../domain/vault-create/importBlocked";
import { createLiveVaultService } from "./createLiveVaultService";
import { parseImportedInto, type ImportedInto } from "./importInto";
import {
  forgetVaultSettings,
  keepVaultSettingsOf,
  peekVaultSettings,
  rememberVaultSettings,
} from "./vaultSettingsMemory";

describe("createLiveVaultService", () => {
  it("starts without settings persist until saveSettings is wired", () => {
    const service = createLiveVaultService({
      listVaults: vi.fn(async () => []),
      endedSessions: vi.fn(async () => []),
      createVault: vi.fn(),
      getSettings: vi.fn(),
    });
    expect(service.canPersistSettings).toBe(false);
  });

  it("answers the taken ids its adapter keeps, and none without one", () => {
    const rpc = {
      listVaults: vi.fn(async () => []),
      endedSessions: vi.fn(async () => []),
      createVault: vi.fn(),
      getSettings: vi.fn(),
    };
    expect(createLiveVaultService(rpc).takenIds()).toEqual([]);
    expect(createLiveVaultService({ ...rpc, takenIds: () => ["work"] }).takenIds()).toEqual([
      "work",
    ]);
  });

  it("enables persist when saveSettings is wired", async () => {
    const saveSettings = vi.fn(async () => ({ unchangedVaults: [], keptFolders: [] }));
    const service = createLiveVaultService({
      listVaults: vi.fn(async () => []),
      endedSessions: vi.fn(async () => []),
      createVault: vi.fn(),
      getSettings: vi.fn(),
      saveSettings,
    });
    expect(service.canPersistSettings).toBe(true);
    const settings = { vault: { id: "notes" } } as never;
    await service.registerSettings("notes", settings);
    expect(saveSettings).toHaveBeenCalledWith("notes", settings, undefined);
  });

  it("forwards rename when wired", async () => {
    const rename = vi.fn(async () => ({
      id: "work-docs",
      previousId: "notes",
      displayName: "Work Docs",
      idChanged: true,
    }));
    const service = createLiveVaultService({
      listVaults: vi.fn(async () => []),
      endedSessions: vi.fn(async () => []),
      createVault: vi.fn(),
      getSettings: vi.fn(),
      saveSettings: vi.fn(),
      rename,
    });
    await expect(service.rename("notes", "Work Docs")).resolves.toEqual({
      id: "work-docs",
      previousId: "notes",
      displayName: "Work Docs",
      idChanged: true,
    });
    expect(rename).toHaveBeenCalledWith("notes", "Work Docs");
  });

  it("routes each kind of import to its own call", async () => {
    const answers = {
      store: vi.fn(),
      seven_zip: vi.fn(),
      files_zip: vi.fn(),
      os_tree: vi.fn(),
    };
    const createVault = vi.fn();
    const service = createLiveVaultService({
      listVaults: vi.fn(async () => []),
      endedSessions: vi.fn(async () => []),
      createVault,
      getSettings: vi.fn(),
      importStore: answers.store,
      import7z: answers.seven_zip,
      importFilesZip: answers.files_zip,
      importOsPath: answers.os_tree,
    });
    for (const kind of ["store", "seven_zip", "files_zip", "os_tree"] as const) {
      const input = {
        password: "secret",
        settings: { vault: { id: "photos" } } as never,
        importPackage: { kind, archivePath: "/tmp/Photos" },
      };
      await service.createVault(input, `job-${kind}`);
      expect(answers[kind]).toHaveBeenCalledExactlyOnceWith(input, `job-${kind}`);
    }
    expect(createVault).not.toHaveBeenCalled();
  });

  it("answers a create from scratch as one that left nothing out", async () => {
    const vault = { id: "notes" } as never;
    const service = createLiveVaultService({
      listVaults: vi.fn(async () => []),
      endedSessions: vi.fn(async () => []),
      createVault: vi.fn(async () => vault),
      getSettings: vi.fn(),
    });
    const input = { password: "secret", settings: { vault: { id: "notes" } } as never };
    await expect(service.createVault(input, "job-1")).resolves.toEqual({
      vault,
      ...parseCreateEnding({}),
    });
  });

  it("imports into a vault, reporting how far its close's backup got", async () => {
    let finish!: (result: ImportedInto) => void;
    const importInto = vi.fn(
      () =>
        new Promise<ImportedInto>((resolve) => {
          finish = resolve;
        }),
    );
    const progress = { bytesDone: 4, bytesTotal: 8, stoppable: true };
    const closePhase = vi.fn(async () => ({
      state: "closing" as const,
      phase: "backup" as const,
      progress,
    }));
    const service = createLiveVaultService({
      listVaults: vi.fn(async () => []),
      endedSessions: vi.fn(async () => []),
      createVault: vi.fn(),
      getSettings: vi.fn(),
      importInto,
      closePhase,
    });
    expect(service.canImportInto).toBe(true);
    const onBackup = vi.fn();
    const input = { password: "secret", source: "/home/a/Photos", leaveOut: false, backup: true };
    const imported = service.importInto("notes", input, "job-1", { onBackup });
    await vi.waitFor(() => expect(onBackup).toHaveBeenCalledWith(progress));
    const result = parseImportedInto({ name: "Photos", imported: 3 });
    finish(result);
    await expect(imported).resolves.toBe(result);
    expect(importInto).toHaveBeenCalledWith("notes", input, "job-1");
    expect(closePhase).toHaveBeenCalledWith("notes");
  });

  it("offers no import into a vault until both of its calls are wired", async () => {
    const service = createLiveVaultService({
      listVaults: vi.fn(async () => []),
      endedSessions: vi.fn(async () => []),
      createVault: vi.fn(),
      getSettings: vi.fn(),
      importInto: vi.fn(),
    });
    expect(service.canImportInto).toBe(false);
    await expect(
      service.importInto(
        "notes",
        { password: "secret", source: "/a", leaveOut: false, backup: false },
        "job-1",
        { onBackup: vi.fn() },
      ),
    ).rejects.toMatchObject({ code: "not_implemented" });
  });

  it("keeps the last read so vault settings open without waiting", async () => {
    forgetVaultSettings("notes");
    const settings = { vault: { id: "notes", display_name: "Notes" } } as never;
    const saveSettings = vi.fn(async () => ({ unchangedVaults: [], keptFolders: [] }));
    const deleteVault = vi.fn(async () => ({ outside: "none" as const, folder: null }));
    const service = createLiveVaultService({
      listVaults: vi.fn(async () => []),
      endedSessions: vi.fn(async () => []),
      createVault: vi.fn(),
      getSettings: vi.fn(async () => settings),
      saveSettings,
      deleteVault,
    });
    expect(peekVaultSettings("notes")).toBeUndefined();
    await service.getSettings("notes");
    expect(peekVaultSettings("notes")).toEqual(settings);
    expect(peekVaultSettings("notes")).not.toBe(settings);
    await service.registerSettings("notes", settings);
    expect(peekVaultSettings("notes")).toEqual(settings);
    await service.deleteVault("notes", {
      mode: "keys",
      outsideBackups: false,
      now: false,
      job: "delete-1",
    });
    expect(peekVaultSettings("notes")).toBeUndefined();
  });

  it("forgets the settings of a data folder that was left", async () => {
    const settings = { vault: { id: "notes", display_name: "Notes" } } as never;
    keepVaultSettingsOf("first");
    rememberVaultSettings("notes", settings);
    keepVaultSettingsOf("first");
    expect(peekVaultSettings("notes")).toEqual(settings);
    keepVaultSettingsOf("second");
    expect(peekVaultSettings("notes")).toBeUndefined();
  });
});
