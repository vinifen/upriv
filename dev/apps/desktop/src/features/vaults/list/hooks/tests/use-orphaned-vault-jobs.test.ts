// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JobProgress, JobService, VaultRow } from "@upriv/shared";
import { JOB_PROGRESS_POLL_MS, useOrphanedVaultJobs } from "@upriv/shared/react";

function row(id: string, session: VaultRow["session"], activeJob: string | null = null): VaultRow {
  return { id, displayName: id, session, storageMode: "encrypted", activeJob };
}

function makeJobs(overrides: Partial<JobService> = {}): JobService {
  return {
    status: vi.fn<JobService["status"]>().mockResolvedValue(null),
    stop: vi.fn<JobService["stop"]>().mockResolvedValue(undefined),
    skipBackup: vi.fn<JobService["skipBackup"]>().mockResolvedValue(false),
    hurry: vi.fn<JobService["hurry"]>().mockResolvedValue(false),
    ...overrides,
  };
}

describe("useOrphanedVaultJobs", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("attaches stoppable rowWork and elapsed clock to an unowned importing row", async () => {
    const progress: JobProgress = {
      bytesDone: 50,
      bytesTotal: 100,
      stoppable: true,
      step: null,
    };
    const jobs = makeJobs({
      status: vi.fn<JobService["status"]>().mockResolvedValue(progress),
    });

    const { result } = renderHook(() =>
      useOrphanedVaultJobs([row("downloads", "importing", "job-1")], [], jobs),
    );

    expect(result.current.rowWork.get("downloads")?.stop).toBe("ready");

    await act(async () => {
      await Promise.resolve();
    });

    expect(jobs.status).toHaveBeenCalledWith("job-1");
    expect(result.current.rowWork.get("downloads")?.startedAt).toEqual(expect.any(Number));
    expect(result.current.rowWork.get("downloads")?.stop).toBe("ready");
  });

  it("ignores vaults owned by the current window", async () => {
    const jobs = makeJobs();
    const { result } = renderHook(() =>
      useOrphanedVaultJobs([row("downloads", "importing", "job-1")], ["downloads"], jobs),
    );

    await act(async () => {
      await Promise.resolve();
    });

    expect(result.current.rowWork).toEqual(new Map());
    expect(jobs.status).not.toHaveBeenCalled();
  });

  it("stops an orphaned job and notifies when it finishes", async () => {
    const status = vi
      .fn<JobService["status"]>()
      .mockResolvedValueOnce({ bytesDone: 10, bytesTotal: 100, stoppable: true, step: null })
      .mockResolvedValueOnce(null);
    const jobs = makeJobs({ status });
    const onJobEnded = vi.fn();

    const { result } = renderHook(() =>
      useOrphanedVaultJobs([row("downloads", "importing", "job-1")], [], jobs, { onJobEnded }),
    );

    await act(async () => {
      await Promise.resolve();
    });

    act(() => {
      expect(result.current.stop("downloads")).toBe(true);
    });
    expect(jobs.stop).toHaveBeenCalledWith("job-1", "user");
    expect(result.current.rowWork.get("downloads")?.stop).toBe("stopping");

    await act(async () => {
      vi.advanceTimersByTime(JOB_PROGRESS_POLL_MS);
      await Promise.resolve();
    });

    expect(onJobEnded).toHaveBeenCalledTimes(1);
  });

  it("restores stop state and calls onStopRefused when the stop is refused", async () => {
    const error = new Error("job_not_stoppable");
    const jobs = makeJobs({
      status: vi
        .fn<JobService["status"]>()
        .mockResolvedValue({ bytesDone: 10, bytesTotal: 100, stoppable: true, step: null }),
      stop: vi.fn<JobService["stop"]>().mockRejectedValue(error),
    });
    const onStopRefused = vi.fn();

    const { result } = renderHook(() =>
      useOrphanedVaultJobs([row("downloads", "importing", "job-1")], [], jobs, { onStopRefused }),
    );

    await act(async () => {
      result.current.stop("downloads");
      await Promise.resolve();
    });

    expect(onStopRefused).toHaveBeenCalledWith(error);
    expect(result.current.rowWork.get("downloads")?.stop).toBe("ready");
  });
});
