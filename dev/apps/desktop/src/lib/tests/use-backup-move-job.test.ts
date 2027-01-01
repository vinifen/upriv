/** @vitest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { JOB_ERROR_CODES, RpcError, type JobService } from "@upriv/shared";
import { useBackupMoveJob } from "@upriv/shared/react";
import { backupServiceStub } from "./backupStubs";

const KEYS = ["data/rotating/20260101000000-notes.zip", "data/rotating/20260102000000-notes.zip"];
const DEST = "/media/usb/upriv-backups/notes";

/** The hook over a move this test settles. */
function setup() {
  let settle!: { resolve: () => void; reject: (error: unknown) => void };
  const move = vi.fn(() => new Promise<void>((resolve, reject) => (settle = { resolve, reject })));
  const jobs: JobService = {
    status: async () => null,
    stop: vi.fn(async () => undefined),
    skipBackup: async () => false,
    hurry: async () => false,
  };
  const on = {
    onMoved: vi.fn(),
    onFailed: vi.fn(),
    onCancelled: vi.fn(),
    onStopRefused: vi.fn(),
    onEnded: vi.fn(),
  };
  const service = backupServiceStub({ move });
  const { result } = renderHook(() => useBackupMoveJob(service, jobs, on));
  const end = async (how: (run: typeof settle) => void) => {
    await act(async () => how(settle));
    await waitFor(() => expect(result.current.job).toBeNull());
  };
  return { result, move, jobs, on, end };
}

describe("useBackupMoveJob", () => {
  it("runs one move at a time, of any vault, and says how many it moved", async () => {
    const { result, move, on, end } = setup();
    act(() => {
      expect(result.current.start("notes", KEYS, DEST)).toBe(true);
    });
    act(() => {
      expect(result.current.start("other", KEYS, DEST)).toBe(false);
    });
    expect(result.current.job).toMatchObject({ vaultId: "notes", keys: KEYS });
    expect(move.mock.calls).toEqual([["notes", KEYS, DEST, result.current.job?.id]]);

    await end((run) => run.resolve());
    expect(on.onMoved).toHaveBeenCalledWith(2);
    expect(on.onEnded).toHaveBeenCalledOnce();
  });

  it("reports a stop as a stop, and the lists are read again", async () => {
    const { result, jobs, on, end } = setup();
    act(() => {
      result.current.start("notes", KEYS, DEST);
    });
    act(() => result.current.stop());
    expect(jobs.stop).toHaveBeenCalledWith(result.current.job?.id, "user");

    await end((run) => run.reject(new RpcError(JOB_ERROR_CODES.STOPPED, "stopped")));
    expect(on.onCancelled).toHaveBeenCalledOnce();
    expect(on.onFailed).not.toHaveBeenCalled();
    expect(on.onEnded).toHaveBeenCalledOnce();
  });

  it("reports a failure, and the lists are read again: some may have moved", async () => {
    const { result, on, end } = setup();
    act(() => {
      result.current.start("notes", KEYS, DEST);
    });
    const error = new Error("io_error");
    await end((run) => run.reject(error));
    expect(on.onFailed).toHaveBeenCalledWith(error);
    expect(on.onMoved).not.toHaveBeenCalled();
    expect(on.onEnded).toHaveBeenCalledOnce();
  });
});
