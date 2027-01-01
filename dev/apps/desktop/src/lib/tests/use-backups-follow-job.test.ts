/** @vitest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  JOB_ERROR_CODES,
  RpcError,
  type BackupService,
  type JobService,
  type VaultRenameResult,
} from "@upriv/shared";
import { useBackupsFollowJob } from "@upriv/shared/react";

const OLD_FOLDER = "/media/usb/upriv-backups/notes";

function renamed(id: string, patch: Partial<VaultRenameResult> = {}): VaultRenameResult {
  return {
    id,
    previousId: "notes",
    displayName: id,
    idChanged: true,
    backupsWaiting: [OLD_FOLDER],
    ...patch,
  };
}

/** The hook over calls that `settle` ends one by one. */
function follower() {
  const running: { resolve: (waiting: string[]) => void; reject: (error: unknown) => void }[] = [];
  const followRename = vi.fn<BackupService["followRename"]>(
    () => new Promise((resolve, reject) => void running.push({ resolve, reject })),
  );
  const jobs = {
    status: async () => null,
    stop: vi.fn<JobService["stop"]>(async () => undefined),
    skipBackup: async () => false,
    hurry: async () => false,
  };
  const on = { onEnded: vi.fn(), onFailed: vi.fn(), onStopRefused: vi.fn() };
  const service = { followRename };
  const { result, rerender } = renderHook(
    ({ epoch }) =>
      useBackupsFollowJob(service, jobs, on, { paused: false, dataFolderEpoch: epoch }),
    { initialProps: { epoch: 0 } },
  );
  return { followRename, jobs, on, result, rerender, running };
}

describe("useBackupsFollowJob", () => {
  it("runs for a vault whose id changed, and names the folders that still wait", async () => {
    const { followRename, on, result, running } = follower();
    act(() => result.current.follow(renamed("notes", { idChanged: false }), false));
    expect(result.current.work.size).toBe(0);

    act(() => result.current.follow(renamed("trip"), true));
    expect(followRename).toHaveBeenCalledWith("trip", "notes", true, expect.any(String));
    expect(result.current.work.get("trip")).toMatchObject({ startedAt: null, stop: "ready" });

    await act(async () => running[0].resolve([OLD_FOLDER]));
    await waitFor(() => expect(result.current.work.size).toBe(0));
    expect(on.onEnded).toHaveBeenCalledWith([OLD_FOLDER]);
  });

  it("runs one vault at a time, and drops a waiting one on Stop", async () => {
    const { followRename, jobs, on, result, running } = follower();
    act(() => result.current.follow(renamed("trip"), false));
    act(() => result.current.follow(renamed("work", { backupsWaiting: ["/b"] }), false));
    act(() => result.current.follow(renamed("home", { backupsWaiting: ["/c"] }), false));
    expect(followRename).toHaveBeenCalledOnce();
    expect(result.current.work.get("work")?.stop).toBe("cancel");

    act(() => result.current.stop("work"));
    expect(jobs.stop).not.toHaveBeenCalled();
    expect(on.onEnded).toHaveBeenCalledWith(["/b"]);

    await act(async () => running[0].resolve([]));
    await waitFor(() => expect(followRename).toHaveBeenCalledTimes(2));
    expect(followRename.mock.lastCall?.[0]).toBe("home");
    expect([...result.current.work.keys()]).toEqual(["home"]);
  });

  it("says what waits after a stop core took before it ran, and after a failure", async () => {
    const { jobs, on, result, running } = follower();
    act(() => result.current.follow(renamed("trip"), false));
    act(() => result.current.stop("trip"));
    expect(jobs.stop).toHaveBeenCalledWith(expect.any(String), "user");
    expect(result.current.work.get("trip")?.stop).toBe("stopping");
    await act(async () => running[0].reject(new RpcError(JOB_ERROR_CODES.STOPPED, "stopped")));
    expect(on.onEnded).toHaveBeenCalledWith([OLD_FOLDER]);

    const error = new RpcError("io_error", "no");
    act(() => result.current.follow(renamed("work"), false));
    await act(async () => running[1].reject(error));
    expect(on.onFailed).toHaveBeenCalledWith(error, [OLD_FOLDER]);
  });

  it("forgets what waits once the data folder is lost", async () => {
    const { followRename, result, rerender, running } = follower();
    act(() => result.current.follow(renamed("trip"), false));
    act(() => result.current.follow(renamed("work"), false));
    rerender({ epoch: 1 });
    await act(async () => running[0].reject(new RpcError("data_folder_not_found", "gone")));
    await waitFor(() => expect(result.current.work.size).toBe(0));
    expect(followRename).toHaveBeenCalledOnce();
  });
});
