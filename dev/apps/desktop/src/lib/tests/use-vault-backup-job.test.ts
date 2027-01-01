/** @vitest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  JOB_ERROR_CODES,
  RpcError,
  type BackupService,
  type JobService,
  type VaultBackupWritten,
} from "@upriv/shared";
import { useVaultBackupJob, type VaultBackupJobEvents } from "@upriv/shared/react";
import { backupEntry, backupServiceStub } from "./backupStubs";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((next, fail) => {
    resolve = next;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const written: VaultBackupWritten = {
  backup: backupEntry("20260101000000", { pinned: true }),
  switched: null,
  outsideBackups: false,
};

function serviceWriting(backUpNow: BackupService["backUpNow"]): BackupService {
  return backupServiceStub({ backUpNow });
}

function jobs(): JobService & { stop: ReturnType<typeof vi.fn> } {
  return {
    status: async () => null,
    stop: vi.fn(async () => undefined),
    skipBackup: async () => false,
    hurry: async () => false,
  };
}

function events(): VaultBackupJobEvents & {
  onBackedUp: ReturnType<typeof vi.fn>;
  onFailed: ReturnType<typeof vi.fn>;
  onCancelled: ReturnType<typeof vi.fn>;
  onStopRefused: ReturnType<typeof vi.fn>;
} {
  return { onBackedUp: vi.fn(), onFailed: vi.fn(), onCancelled: vi.fn(), onStopRefused: vi.fn() };
}

describe("useVaultBackupJob", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("holds the job until the backup lands, then reports it", async () => {
    const run = deferred<VaultBackupWritten>();
    const backUpNow = vi.fn<BackupService["backUpNow"]>(() => run.promise);
    const on = events();
    const service = serviceWriting(backUpNow);
    const { result } = renderHook(() => useVaultBackupJob(service, jobs(), on));

    act(() => {
      expect(result.current.start("vault-a")).toBe(true);
    });
    expect(result.current.job?.vaultId).toBe("vault-a");
    expect(backUpNow).toHaveBeenCalledWith("vault-a", result.current.job?.id);

    await act(async () => {
      run.resolve(written);
    });
    await waitFor(() => expect(result.current.job).toBeNull());
    expect(on.onBackedUp).toHaveBeenCalledWith("vault-a", written);
    expect(on.onFailed).not.toHaveBeenCalled();
  });

  it("runs manual backups in FIFO order and cancels only the selected waiting request", async () => {
    const first = deferred<VaultBackupWritten>();
    const second = deferred<VaultBackupWritten>();
    const backUpNow = vi
      .fn<BackupService["backUpNow"]>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockResolvedValue(written);
    const service = serviceWriting(backUpNow);
    const core = jobs();
    const { result } = renderHook(() => useVaultBackupJob(service, core, events()));
    act(() => {
      for (const id of ["a", "b", "c", "d"]) expect(result.current.start(id)).toBe(true);
    });
    expect(result.current.start("a")).toBe(false);
    expect(result.current.start("b")).toBe(false);
    expect(result.current.waiting.map((item) => item.vaultId)).toEqual(["b", "c", "d"]);
    const queued = result.current.forVault("c")!;
    expect(queued.queued).toBe(true);
    act(() => result.current.cancel(queued.id));
    expect(result.current.forVault("c")).toBeNull();
    expect(core.stop).not.toHaveBeenCalled();
    expect(backUpNow).toHaveBeenCalledTimes(1);
    await act(async () => first.resolve(written));
    expect(result.current.job?.vaultId).toBe("b");
    await act(async () => second.resolve(written));
    expect(backUpNow.mock.calls.map(([vault]) => vault)).toEqual(["a", "b", "d"]);
    expect(result.current.waiting).toEqual([]);
    expect(result.current.job).toBeNull();
  });

  it.each(["stop", "failure"])(
    "advances after a %s and ignores a late cancellation",
    async (reason) => {
      const run = deferred<VaultBackupWritten>();
      const next = deferred<VaultBackupWritten>();
      const service = serviceWriting(
        vi.fn().mockReturnValueOnce(run.promise).mockReturnValueOnce(next.promise),
      );
      const core = jobs();
      const { result } = renderHook(() => useVaultBackupJob(service, core, events()));
      act(() => {
        result.current.start("a");
        result.current.start("b");
      });
      const queued = result.current.waiting[0];
      const staleStop = result.current.stop;
      await act(async () =>
        run.reject(
          reason === "stop" ? new RpcError(JOB_ERROR_CODES.STOPPED, "stop") : new Error("failed"),
        ),
      );
      act(() => result.current.cancel(queued.id));
      act(() => staleStop());
      expect(result.current.job?.vaultId).toBe("b");
      expect(core.stop).not.toHaveBeenCalled();
      await act(async () => next.resolve(written));
    },
  );

  it.each(["quit", "switch"])("drops waiting requests on %s", async (reason) => {
    const first = deferred<VaultBackupWritten>();
    const backUpNow = vi.fn(() => first.promise);
    const service = serviceWriting(backUpNow);
    const { result, rerender } = renderHook(
      (options) => useVaultBackupJob(service, jobs(), events(), options),
      { initialProps: { paused: false, dataFolderEpoch: 1 } },
    );
    act(() => {
      result.current.start("a");
      result.current.start("b");
    });
    rerender({ paused: reason === "quit", dataFolderEpoch: reason === "switch" ? 2 : 1 });
    await act(async () => first.resolve(written));
    expect(result.current.waiting).toEqual([]);
    expect(backUpNow).toHaveBeenCalledTimes(1);
  });

  it("reports a failure and frees the job", async () => {
    const run = deferred<VaultBackupWritten>();
    const service = serviceWriting(() => run.promise);
    const on = events();
    const { result } = renderHook(() => useVaultBackupJob(service, jobs(), on));

    act(() => {
      result.current.start("vault-a");
    });
    const error = new Error("vault_busy");
    await act(async () => {
      run.reject(error);
    });
    await waitFor(() => expect(result.current.job).toBeNull());
    expect(on.onFailed).toHaveBeenCalledWith("vault-a", error);
    expect(on.onBackedUp).not.toHaveBeenCalled();
  });

  it("has no time limit: a backup an hour long still lands", async () => {
    vi.useFakeTimers();
    const run = deferred<VaultBackupWritten>();
    const runner = jobs();
    const on = events();
    const { result } = renderHook(() =>
      useVaultBackupJob(
        serviceWriting(() => run.promise),
        runner,
        on,
      ),
    );

    act(() => {
      result.current.start("vault-a");
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60 * 60 * 1_000);
    });
    expect(result.current.job?.vaultId).toBe("vault-a");
    expect(runner.stop).not.toHaveBeenCalled();

    await act(async () => {
      run.resolve(written);
    });
    expect(on.onBackedUp).toHaveBeenCalledWith("vault-a", written);
  });

  it("stops in core when asked, and reports the stop, not a failure", async () => {
    const run = deferred<VaultBackupWritten>();
    const backUpNow = vi.fn<BackupService["backUpNow"]>(() => run.promise);
    const runner = jobs();
    const on = events();
    const { result } = renderHook(() => useVaultBackupJob(serviceWriting(backUpNow), runner, on));

    act(() => {
      result.current.start("vault-a");
    });
    act(() => result.current.stop());
    expect(runner.stop).toHaveBeenCalledWith(backUpNow.mock.calls[0][1], "user");
    expect(result.current.job?.stoppingSince).not.toBeNull();

    await act(async () => {
      run.reject(new RpcError(JOB_ERROR_CODES.STOPPED, "stopped"));
    });
    await waitFor(() => expect(result.current.job).toBeNull());
    expect(on.onCancelled).toHaveBeenCalledWith("vault-a");
    expect(on.onFailed).not.toHaveBeenCalled();
  });

  it("keeps running when core refuses the stop in its last step", async () => {
    const refusal = new RpcError(JOB_ERROR_CODES.NOT_STOPPABLE, "finishing");
    const runner: JobService = {
      status: async () => null,
      stop: vi.fn(async () => Promise.reject(refusal)),
      skipBackup: async () => false,
      hurry: async () => false,
    };
    const on = events();
    const service = serviceWriting(() => new Promise<VaultBackupWritten>(() => undefined));
    const { result } = renderHook(() => useVaultBackupJob(service, runner, on));

    act(() => {
      result.current.start("vault-a");
    });
    await act(async () => {
      result.current.stop();
    });
    expect(on.onStopRefused).toHaveBeenCalledWith("vault-a", refusal);
    expect(result.current.job?.stoppingSince).toBeNull();
  });
});
