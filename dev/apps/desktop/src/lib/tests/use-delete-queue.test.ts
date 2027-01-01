/** @vitest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  JOB_ERROR_CODES,
  RpcError,
  type BackupDeleteInput,
  type BackupDeleteItem,
  type BackupDeleteOutcome,
  type JobProgress,
  type JobService,
  type VaultDeleteInput,
  type VaultDeleteItem,
  type VaultDeleteOutcome,
} from "@upriv/shared";
import { useDeleteQueue, type DeleteQueueEvents } from "@upriv/shared/react";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((next, fail) => {
    resolve = next;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const VAULT_DONE: VaultDeleteOutcome = { outside: "none", folder: null };
const BACKUPS_DONE: BackupDeleteOutcome = { removed: 1, keptFolders: [] };
const RUNNING: JobProgress = { bytesDone: 0, bytesTotal: 10, stoppable: true };

function vault(vaultId: string, patch: Partial<VaultDeleteItem> = {}): VaultDeleteItem {
  return {
    kind: "vault",
    vaultId,
    displayName: vaultId,
    mode: "keys",
    outsideBackups: false,
    now: false,
    ...patch,
  };
}

function backups(
  vaultId: string,
  keys: string[],
  patch: Partial<BackupDeleteItem> = {},
): BackupDeleteItem {
  return {
    kind: "backups",
    vaultId,
    displayName: vaultId,
    keys,
    mode: "keys",
    now: false,
    ...patch,
  };
}

/** Services whose deletes each wait for the test to end them. */
function services() {
  const vaultRuns: ReturnType<typeof deferred<VaultDeleteOutcome>>[] = [];
  const backupRuns: ReturnType<typeof deferred<BackupDeleteOutcome>>[] = [];
  const deleteVault = vi.fn((_vaultId: string, _input: VaultDeleteInput) => {
    const run = deferred<VaultDeleteOutcome>();
    vaultRuns.push(run);
    return run.promise;
  });
  const deleteBackups = vi.fn((_vaultId: string, _input: BackupDeleteInput) => {
    const run = deferred<BackupDeleteOutcome>();
    backupRuns.push(run);
    return run.promise;
  });
  return { vaultService: { deleteVault }, backupService: { deleteBackups }, vaultRuns, backupRuns };
}

/** A job service where every job core is asked about runs. */
function jobs(started = true): JobService & { hurry: ReturnType<typeof vi.fn> } {
  return {
    status: async () => (started ? RUNNING : null),
    stop: async () => undefined,
    skipBackup: async () => false,
    hurry: vi.fn(async () => true),
  };
}

function events() {
  return {
    onDone: vi.fn<DeleteQueueEvents["onDone"]>(),
    onFailed: vi.fn<DeleteQueueEvents["onFailed"]>(),
    onStopped: vi.fn<DeleteQueueEvents["onStopped"]>(),
  };
}

function render(
  options: {
    paused?: boolean;
    blocked?: boolean;
    dataFolderEpoch?: number;
    started?: boolean;
  } = {},
) {
  const svc = services();
  const runner = jobs(options.started ?? true);
  const on = events();
  const hook = renderHook(
    ({
      paused,
      blocked,
      dataFolderEpoch,
    }: {
      paused: boolean;
      blocked?: boolean;
      dataFolderEpoch: number;
    }) =>
      useDeleteQueue(svc.vaultService, svc.backupService, runner, on, {
        paused,
        blocked,
        dataFolderEpoch,
      }),
    {
      initialProps: {
        paused: options.paused ?? false,
        blocked: options.blocked ?? false,
        dataFolderEpoch: options.dataFolderEpoch ?? 0,
      } as { paused: boolean; blocked?: boolean; dataFolderEpoch: number },
    },
  );
  return { ...svc, runner, on, ...hook };
}

describe("useDeleteQueue", () => {
  it("runs one delete at a time, first in first run, and starts the next once one ends", async () => {
    const { result, vaultService, backupService, vaultRuns, backupRuns, on } = render();
    act(() => {
      expect(result.current.enqueue(vault("notes", { mode: "all", outsideBackups: true }))).toBe(
        true,
      );
      expect(
        result.current.enqueue(backups("work", ["data/rotating/a.zip"], { mode: "none" })),
      ).toBe(true);
    });
    await waitFor(() => expect(vaultService.deleteVault).toHaveBeenCalledOnce());
    const jobId = result.current.running?.id;
    expect(vaultService.deleteVault).toHaveBeenCalledWith("notes", {
      mode: "all",
      outsideBackups: true,
      now: false,
      job: jobId,
    });
    expect(backupService.deleteBackups).not.toHaveBeenCalled();
    expect(result.current.waiting.map((item) => item.vaultId)).toEqual(["work"]);
    expect(result.current.pipeline.deletingVaultIds).toEqual(["notes"]);
    expect(result.current.pipeline.deletingBackupsVaultIds).toEqual(["work"]);
    expect(result.current.pipeline.rowWork.get("work")).toBeUndefined();

    await act(async () => {
      vaultRuns[0].resolve(VAULT_DONE);
    });
    await waitFor(() => expect(backupService.deleteBackups).toHaveBeenCalledOnce());
    expect(on.onDone).toHaveBeenCalledWith({
      kind: "vault",
      item: vault("notes", { mode: "all", outsideBackups: true }),
      outcome: VAULT_DONE,
    });
    // Core reads the mode from the vault's setting: the request names none.
    expect(backupService.deleteBackups.mock.calls[0][1]).toEqual({
      keys: ["data/rotating/a.zip"],
      now: false,
      job: expect.any(String),
    });
    expect(result.current.waiting).toEqual([]);

    await act(async () => {
      backupRuns[0].resolve(BACKUPS_DONE);
    });
    await waitFor(() => expect(result.current.running).toBeNull());
    expect(on.onDone).toHaveBeenLastCalledWith({
      kind: "backups",
      item: backups("work", ["data/rotating/a.zip"], { mode: "none" }),
      outcome: BACKUPS_DONE,
    });
  });

  it("refuses what overlaps a delete running or waiting", async () => {
    const { result, vaultService } = render();
    act(() => {
      expect(result.current.enqueue(backups("notes", ["data/rotating/a.zip"]))).toBe(true);
      expect(result.current.enqueue(vault("work"))).toBe(true);
    });
    await waitFor(() => expect(result.current.running?.vaultId).toBe("notes"));
    act(() => {
      // The running one covers these keys, and its vault.
      expect(result.current.enqueue(backups("notes", ["data/rotating/a.zip"]))).toBe(false);
      expect(result.current.enqueue(vault("notes"))).toBe(false);
      // Other backups of a vault whose backups are deleting may join.
      expect(result.current.enqueue(backups("notes", ["data/rotating/b.zip"]))).toBe(true);
      // The waiting delete of a vault covers its backups.
      expect(result.current.enqueue(backups("work", ["data/rotating/c.zip"]))).toBe(false);
    });
    expect(result.current.waiting.map((item) => item.kind)).toEqual(["vault", "backups"]);
    expect(vaultService.deleteVault).not.toHaveBeenCalled();
  });

  it("cancels a waiting delete, which never reaches core", async () => {
    const { result, vaultRuns, vaultService } = render();
    act(() => {
      result.current.enqueue(vault("notes"));
      result.current.enqueue(vault("work"));
    });
    await waitFor(() => expect(result.current.waiting).toHaveLength(1));
    act(() => {
      result.current.cancel(result.current.waiting[0].id);
    });
    expect(result.current.waiting).toEqual([]);
    await act(async () => {
      vaultRuns[0].resolve(VAULT_DONE);
    });
    await waitFor(() => expect(result.current.running).toBeNull());
    expect(vaultService.deleteVault).toHaveBeenCalledOnce();
  });

  it("asks Delete now of a running delete that overwrites, once", async () => {
    const { result, runner } = render();
    act(() => {
      result.current.enqueue(vault("notes"));
    });
    await waitFor(() => expect(result.current.running?.startedAt).not.toBeNull());
    expect(result.current.deleteNowOffered).toBe(true);
    expect(result.current.pipeline.overwritingDeleteVaultIds).toEqual(["notes"]);
    act(() => {
      result.current.deleteNow();
    });
    expect(runner.hurry).toHaveBeenCalledWith(result.current.running?.id);
    expect(result.current.deleteNowOffered).toBe(false);
    expect(result.current.pipeline.overwritingDeleteVaultIds).toEqual([]);
    expect(result.current.pipeline.deleteNowVaultIds).toEqual(["notes"]);
    act(() => {
      result.current.deleteNow();
    });
    expect(runner.hurry).toHaveBeenCalledOnce();
  });

  it("offers no Delete now before core starts a delete, or for a delete that overwrites nothing", async () => {
    const waitingForLane = render({ started: false });
    act(() => {
      waitingForLane.result.current.enqueue(vault("notes"));
    });
    await waitFor(() => expect(waitingForLane.result.current.running).not.toBeNull());
    expect(waitingForLane.result.current.deleteNowOffered).toBe(false);
    act(() => {
      waitingForLane.result.current.deleteNow();
    });
    expect(waitingForLane.runner.hurry).not.toHaveBeenCalled();

    const plain = render();
    act(() => {
      plain.result.current.enqueue(vault("notes", { mode: "none" }));
    });
    await waitFor(() => expect(plain.result.current.running?.startedAt).not.toBeNull());
    expect(plain.result.current.deleteNowOffered).toBe(false);
    act(() => {
      plain.result.current.deleteNow();
    });
    expect(plain.runner.hurry).not.toHaveBeenCalled();
  });

  it("takes Delete now back when core did not take it", async () => {
    const { result, runner } = render();
    runner.hurry.mockRejectedValueOnce(new RpcError("internal_error", "no"));
    act(() => {
      result.current.enqueue(vault("notes"));
    });
    await waitFor(() => expect(result.current.running?.startedAt).not.toBeNull());
    act(() => {
      result.current.deleteNow();
    });
    expect(result.current.deleteNowOffered).toBe(false);
    await waitFor(() => expect(result.current.deleteNowOffered).toBe(true));
  });

  it("starts nothing once paused for the quit, and drops what waits", async () => {
    const { result, rerender, vaultService, vaultRuns } = render();
    act(() => {
      result.current.enqueue(vault("notes"));
      result.current.enqueue(vault("work"));
    });
    await waitFor(() => expect(result.current.waiting).toHaveLength(1));
    rerender({ paused: true, dataFolderEpoch: 0 });
    expect(result.current.waiting).toEqual([]);
    act(() => {
      expect(result.current.enqueue(vault("old"))).toBe(false);
    });
    await act(async () => {
      vaultRuns[0].resolve(VAULT_DONE);
    });
    await waitFor(() => expect(result.current.running).toBeNull());
    expect(vaultService.deleteVault).toHaveBeenCalledOnce();
  });

  it("drops what waits when the data folder is lost", async () => {
    const { result, rerender } = render();
    act(() => {
      result.current.enqueue(vault("notes"));
      result.current.enqueue(vault("work"));
    });
    await waitFor(() => expect(result.current.waiting).toHaveLength(1));
    rerender({ paused: false, dataFolderEpoch: 1 });
    expect(result.current.waiting).toEqual([]);
    expect(result.current.running?.vaultId).toBe("notes");
  });

  it("reports a failure and a stop by the quit, then goes on with the next", async () => {
    const { result, vaultRuns, backupRuns, on } = render();
    act(() => {
      result.current.enqueue(vault("notes"));
      result.current.enqueue(backups("work", ["data/rotating/a.zip"]));
    });
    await waitFor(() => expect(vaultRuns).toHaveLength(1));
    const failure = new RpcError("io_error", "disk");
    await act(async () => {
      vaultRuns[0].reject(failure);
    });
    await waitFor(() => expect(backupRuns).toHaveLength(1));
    expect(on.onFailed).toHaveBeenCalledWith(failure, vault("notes"));

    await act(async () => {
      backupRuns[0].reject(new RpcError(JOB_ERROR_CODES.STOPPED, "quit"));
    });
    await waitFor(() => expect(result.current.running).toBeNull());
    expect(on.onStopped).toHaveBeenCalledWith(backups("work", ["data/rotating/a.zip"]));
    expect(on.onDone).not.toHaveBeenCalled();
  });

  it("holds queued deletes in waiting while blocked by a data folder delete, and starts them once unblocked", async () => {
    const { result, vaultService, rerender } = render({ blocked: true });
    act(() => {
      expect(result.current.enqueue(vault("notes"))).toBe(true);
    });
    expect(result.current.running).toBeNull();
    expect(result.current.waiting).toHaveLength(1);
    expect(vaultService.deleteVault).not.toHaveBeenCalled();

    rerender({ paused: false, blocked: false, dataFolderEpoch: 0 });
    await waitFor(() => expect(vaultService.deleteVault).toHaveBeenCalledOnce());
    expect(result.current.waiting).toEqual([]);
  });
});
