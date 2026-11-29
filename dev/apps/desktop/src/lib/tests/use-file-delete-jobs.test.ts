/** @vitest-environment jsdom */
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JobProgress, JobService } from "@upriv/shared";
import { JOB_PROGRESS_POLL_MS, useFileDeleteJobs } from "@upriv/shared/react";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function jobs(byId: Record<string, JobProgress | null> = {}) {
  const service = {
    status: vi.fn(async (job: string) => byId[job] ?? null),
    cancel: vi.fn(async () => undefined),
    skipBackup: async () => false,
    hurry: async () => false,
  } satisfies JobService;
  return service;
}

describe("useFileDeleteJobs", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("runs each delete under a job id of its own, and shows nothing once they end", async () => {
    const runner = jobs();
    const { result } = renderHook(() => useFileDeleteJobs(runner));
    expect(result.current.work).toBeNull();

    const first = deferred<string>();
    const second = deferred<string>();
    const ids: string[] = [];
    let firstDone!: Promise<string>;
    let secondDone!: Promise<string>;
    const before = Date.now();
    act(() => {
      firstDone = result.current.run((job) => {
        ids.push(job);
        return first.promise;
      });
      secondDone = result.current.run((job) => {
        ids.push(job);
        return second.promise;
      });
    });
    expect(ids).toHaveLength(2);
    expect(ids[0]).not.toBe(ids[1]);
    expect(result.current.work).toMatchObject({
      startedAt: null,
      stoppable: true,
      stoppingSince: null,
    });
    const askedAt = result.current.work!.requestedAt;
    expect(askedAt).toBeGreaterThanOrEqual(before);

    await act(async () => {
      first.resolve("one");
      await firstDone;
    });
    // The second is the oldest now: the line follows it.
    expect(result.current.work?.requestedAt).toBeGreaterThanOrEqual(askedAt);
    expect(result.current.work).not.toBeNull();
    await act(async () => {
      second.resolve("two");
      await expect(secondDone).resolves.toBe("two");
    });
    expect(result.current.work).toBeNull();
  });

  it("counts from when core started the oldest delete still running", async () => {
    vi.useFakeTimers();
    const answers: Record<string, JobProgress | null> = {};
    const runner = jobs(answers);
    const { result } = renderHook(() => useFileDeleteJobs(runner));
    const work = deferred<void>();
    let job = "";
    act(() => {
      void result.current.run((id) => {
        job = id;
        return work.promise;
      });
    });
    // Waiting for its lane: no clock yet.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(JOB_PROGRESS_POLL_MS * 2);
    });
    expect(result.current.work?.startedAt).toBeNull();

    answers[job] = { bytesDone: 0, bytesTotal: 0, stoppable: true };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(JOB_PROGRESS_POLL_MS);
    });
    expect(result.current.work?.startedAt).not.toBeNull();
    expect(result.current.work?.stoppable).toBe(true);

    // Its last step refuses a stop: the line's Stop says so.
    answers[job] = { bytesDone: 0, bytesTotal: 0, stoppable: false };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(JOB_PROGRESS_POLL_MS);
    });
    expect(result.current.work?.stoppable).toBe(false);
    await act(async () => {
      work.resolve();
      await work.promise;
    });
    expect(result.current.work).toBeNull();
  });

  it("stops every delete in flight, and forgets the Stop when they end", async () => {
    const runner = jobs();
    const { result } = renderHook(() => useFileDeleteJobs(runner));

    // Nothing in flight: nothing to stop.
    act(() => result.current.stop());
    expect(runner.cancel).not.toHaveBeenCalled();

    const first = deferred<void>();
    const second = deferred<void>();
    const ids: string[] = [];
    let done!: Promise<unknown>;
    act(() => {
      done = Promise.all([
        result.current.run((job) => {
          ids.push(job);
          return first.promise;
        }),
        result.current.run((job) => {
          ids.push(job);
          return second.promise;
        }),
      ]);
    });
    act(() => result.current.stop());
    expect(runner.cancel).toHaveBeenCalledTimes(2);
    expect(runner.cancel).toHaveBeenCalledWith(ids[0], "user");
    expect(runner.cancel).toHaveBeenCalledWith(ids[1], "user");
    const since = result.current.work?.stoppingSince;
    expect(since).not.toBeNull();

    // A second press keeps when Stop was first asked.
    act(() => result.current.stop());
    expect(result.current.work?.stoppingSince).toBe(since);

    await act(async () => {
      first.resolve();
      second.resolve();
      await done;
    });
    expect(result.current.work).toBeNull();

    const next = deferred<void>();
    act(() => {
      void result.current.run(() => next.promise);
    });
    expect(result.current.work?.stoppingSince).toBeNull();
    await act(async () => {
      next.resolve();
      await next.promise;
    });
  });

  it("ends its tracking when a delete fails, and passes the failure on", async () => {
    const runner = jobs();
    const { result } = renderHook(() => useFileDeleteJobs(runner));
    let failed!: Promise<never>;
    act(() => {
      failed = result.current.run(() => Promise.reject(new Error("disk")));
    });
    await act(async () => {
      await expect(failed).rejects.toThrow("disk");
    });
    expect(result.current.work).toBeNull();
  });
});
