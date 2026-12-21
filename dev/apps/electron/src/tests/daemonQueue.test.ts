import type { ChildProcess } from "node:child_process";
import { afterEach, expect, it, vi } from "vitest";
import { daemonRpc, type DaemonConnection } from "../daemon";

vi.mock("electron", () => ({ app: {} }));

function queued() {
  let release!: () => void;
  const write = vi.fn((_line: string, done: () => void) => done());
  const connection: DaemonConnection = {
    process: { stdin: { writable: true, write } } as unknown as ChildProcess,
    nextRequestId: 1,
    pending: new Map(),
    eventListeners: new Set(),
    alive: true,
    writeChain: new Promise<void>((resolve) => {
      release = resolve;
    }),
  };
  return { connection, release, write };
}

afterEach(() => {
  vi.useRealTimers();
});

it("drops an expired queued request and still sends the next one once", async () => {
  vi.useFakeTimers();
  const { connection, release, write } = queued();
  const expired = daemonRpc(connection, "first", { password: "fixture" }, 5);
  const next = daemonRpc(connection, "next", {}, 0);
  const check = expect(expired).rejects.toThrow("rpc_timeout");
  await vi.advanceTimersByTimeAsync(6);
  await check;
  expect(connection.pending.has(1)).toBe(false);
  release();
  await connection.writeChain;
  expect(write).toHaveBeenCalledTimes(1);
  expect(JSON.parse(write.mock.calls[0][0]).method).toBe("next");
  expect(connection.pending.get(2)?.line).toBeNull();
  connection.pending.get(2)?.resolve(true);
  await expect(next).resolves.toBe(true);
});

it("leaves no payload or deadline when serialization fails", async () => {
  vi.useFakeTimers();
  const { connection, write } = queued();
  await expect(daemonRpc(connection, "bad", { value: 1n })).rejects.toThrow();
  expect(vi.getTimerCount()).toBe(0);
  expect(connection.pending.size).toBe(0);
  expect(write).not.toHaveBeenCalled();
});

it("releases pending state and clears the timer on a write failure", async () => {
  vi.useFakeTimers();
  const { connection, release, write } = queued();
  write.mockImplementationOnce(() => {
    throw new Error("closed pipe");
  });
  const request = daemonRpc(connection, "test");
  release();
  await expect(request).rejects.toThrow("closed pipe");
  expect(connection.pending.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});
