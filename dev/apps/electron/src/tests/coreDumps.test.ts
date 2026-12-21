import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { descendantPids, keepMemoryOutOfCrashDumps } from "../coreDumps";

/** A `/proc` with one folder per process: its `stat` names its parent. */
function fakeProc(processes: Record<number, { name: string; parent: number } | null>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "upriv-proc-"));
  fs.mkdirSync(path.join(dir, "self"));
  for (const [pid, entry] of Object.entries(processes)) {
    fs.mkdirSync(path.join(dir, pid));
    fs.writeFileSync(path.join(dir, pid, "coredump_filter"), "00000033\n");
    if (entry) {
      fs.writeFileSync(path.join(dir, pid, "stat"), `${pid} (${entry.name}) S ${entry.parent} 7 7`);
    }
  }
  return dir;
}

const filter = (dir: string, pid: number) =>
  fs.readFileSync(path.join(dir, String(pid), "coredump_filter"), "utf8");

describe("keepMemoryOutOfCrashDumps", () => {
  it("reports an unavailable main filter without logging paths or aborting startup", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      keepMemoryOutOfCrashDumps(123, path.join(os.tmpdir(), "upriv-missing-proc", "absent"));
      expect(warn).toHaveBeenCalledWith("upriv: main process dump filter unavailable");
      expect(JSON.stringify(warn.mock.calls)).not.toContain("upriv-missing-proc");
    } finally {
      warn.mockRestore();
    }
  });

  it("clears the filter of a process and every process under it, and of no other", () => {
    const dir = fakeProc({
      1: { name: "init", parent: 0 },
      100: { name: "upriv", parent: 1 },
      101: { name: "a) S 1 (b", parent: 100 },
      102: { name: "upriv", parent: 101 },
      103: null,
      200: { name: "other", parent: 1 },
    });

    expect(descendantPids(100, dir).sort()).toEqual([101, 102]);
    keepMemoryOutOfCrashDumps(100, dir);

    for (const pid of [100, 101, 102]) expect(filter(dir, pid)).toBe("0");
    for (const pid of [1, 103, 200]) expect(filter(dir, pid)).toBe("00000033\n");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.runIf(process.platform === "linux")("clears a running process's filter", async () => {
    const child = spawn("sleep", ["30"], { stdio: "ignore" });
    try {
      await new Promise((resolve) => child.once("spawn", resolve));
      expect(descendantPids(process.pid)).toContain(child.pid);

      keepMemoryOutOfCrashDumps(child.pid!);

      expect(filter("/proc", child.pid!).trim()).toBe("00000000");
    } finally {
      child.kill();
    }
  });
});
