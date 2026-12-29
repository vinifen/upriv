/** @vitest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  JOB_ERROR_CODES,
  RpcError,
  VAULT_ERROR_CODES,
  parseImportedInto,
  type ClosePhaseEvents,
  type ImportIntoChoice,
  type ImportIntoInput,
  type ImportedInto,
  type JobService,
  type VaultLifecycleService,
  type VaultService,
} from "@upriv/shared";
import { useImportIntoJob, type ImportIntoJobEvents } from "@upriv/shared/react";

const TARGET = { vaultId: "notes", vaultName: "Notes", sourceName: "Photos" };
const CHOICE: ImportIntoChoice = {
  source: { path: "/home/a/Photos", name: "Photos", kind: "folder" },
  backup: true,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((next, fail) => {
    resolve = next;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function setup() {
  const runs: {
    input: ImportIntoInput;
    events: ClosePhaseEvents;
    answer: ReturnType<typeof deferred<ImportedInto>>;
  }[] = [];
  const importInto = vi.fn(
    (_id: string, input: ImportIntoInput, _job: string, events: ClosePhaseEvents) => {
      const answer = deferred<ImportedInto>();
      runs.push({ input, events, answer });
      return answer.promise;
    },
  );
  const vaults = { importInto } as unknown as VaultService;
  const hurryClose = vi.fn(async () => true);
  const lifecycle = { hurryClose } as unknown as VaultLifecycleService;
  const jobs: JobService = {
    status: vi.fn(async () => null),
    stop: vi.fn(async () => undefined),
    skipBackup: async () => false,
    hurry: async () => false,
  };
  const events: ImportIntoJobEvents = {
    onImported: vi.fn(),
    onBlocked: vi.fn(),
    onFailed: vi.fn(),
    onCancelled: vi.fn(),
    onStopRefused: vi.fn(),
  };
  const hook = renderHook(() => useImportIntoJob(vaults, lifecycle, jobs, events));
  return { hook, runs, events, hurryClose, jobs };
}

describe("useImportIntoJob", () => {
  it("runs one import at a time, with the window's choice, and ends with its answer", async () => {
    const { hook, runs, events } = setup();
    act(() => {
      expect(hook.result.current.importInto(TARGET, CHOICE, "secret")).toBe(true);
    });
    expect(hook.result.current.job).toMatchObject(TARGET);
    expect(runs[0].input).toEqual({
      password: "secret",
      source: "/home/a/Photos",
      leaveOut: false,
      backup: true,
    });
    act(() => {
      expect(hook.result.current.importInto(TARGET, CHOICE, "secret")).toBe(false);
    });

    const result = parseImportedInto({ name: "Photos", imported: 2 });
    await act(async () => runs[0].answer.resolve(result));
    expect(events.onImported).toHaveBeenCalledWith(result, TARGET);
    expect(hook.result.current.job).toBeNull();
  });

  it("sends the name of a source whose path does not end in it", () => {
    const { hook, runs } = setup();
    const picked: ImportIntoChoice = {
      source: {
        path: "/upriv-saf-tree/3f2a",
        name: "Camera",
        kind: "folder",
        namedByPicker: true,
      },
      backup: false,
    };
    act(() => {
      hook.result.current.importInto(TARGET, picked, "secret");
    });
    expect(runs[0].input).toEqual({
      password: "secret",
      source: "/upriv-saf-tree/3f2a",
      name: "Camera",
      leaveOut: false,
      backup: false,
    });
  });

  it("shows how far its close's backup got, and ends that zip on Stop", async () => {
    const { hook, runs, hurryClose } = setup();
    act(() => {
      hook.result.current.importInto(TARGET, CHOICE, "secret");
    });
    const progress = { bytesDone: 1, bytesTotal: 4, stoppable: true };
    act(() => runs[0].events.onBackup(progress));
    expect(hook.result.current.closeBackup).toMatchObject({ vaultId: "notes", progress });
    act(() => hook.result.current.stopBackup());
    expect(hook.result.current.closeBackup?.stoppingSince).not.toBeNull();
    await waitFor(() => expect(hurryClose).toHaveBeenCalledWith("notes", true));

    await act(async () => runs[0].answer.resolve(parseImportedInto({ name: "Photos" })));
    expect(hook.result.current.closeBackup).toBeNull();
  });

  it("hands over a refusal for blocked items, with a run without them on the same password", async () => {
    const { hook, runs, events } = setup();
    act(() => {
      hook.result.current.importInto(TARGET, CHOICE, "secret");
    });
    const blocked = new RpcError(VAULT_ERROR_CODES.IMPORT_BLOCKED, "blocked", {
      count: 1,
      items: [{ path: "Photos/db", reason: "permission" }],
    });
    await act(async () => runs[0].answer.reject(blocked));
    const [list, target, leaveOut] = vi.mocked(events.onBlocked).mock.calls[0];
    expect(list.count).toBe(1);
    expect(target).toEqual(TARGET);
    act(() => {
      expect(leaveOut?.()).toBe(true);
    });
    expect(runs[1].input).toEqual({
      password: "secret",
      source: "/home/a/Photos",
      leaveOut: true,
      backup: true,
    });
  });

  it("offers no run without them when the chosen item itself is blocked", async () => {
    const { hook, runs, events } = setup();
    act(() => {
      hook.result.current.importInto(TARGET, CHOICE, "secret");
    });
    const whole = new RpcError(VAULT_ERROR_CODES.IMPORT_BLOCKED, "blocked", {
      count: 1,
      items: [{ path: "Photos", reason: "permission" }],
      whole: true,
    });
    await act(async () => runs[0].answer.reject(whole));
    expect(vi.mocked(events.onBlocked).mock.calls[0][2]).toBeNull();
    expect(hook.result.current.failure).toBeNull();
  });

  it("hands over a failure, and gives a stop before the unlock its own end", async () => {
    const { hook, runs, events } = setup();
    act(() => {
      hook.result.current.importInto(TARGET, CHOICE, "wrong");
    });
    const wrong = new RpcError(VAULT_ERROR_CODES.WRONG_PASSWORD, "wrong");
    await act(async () => runs[0].answer.reject(wrong));
    expect(events.onFailed).toHaveBeenCalledWith(wrong, TARGET);
    expect(hook.result.current.failure).toEqual({ target: TARGET, error: wrong });

    act(() => {
      hook.result.current.importInto(TARGET, CHOICE, "secret");
    });
    expect(hook.result.current.failure).toBeNull();
    await act(async () => runs[1].answer.reject(new RpcError(JOB_ERROR_CODES.STOPPED, "stopped")));
    expect(events.onCancelled).toHaveBeenCalledWith(TARGET);
    expect(hook.result.current.failure).toBeNull();
  });
});
