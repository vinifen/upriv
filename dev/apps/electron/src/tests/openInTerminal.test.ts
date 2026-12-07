import { describe, expect, it, vi } from "vitest";
import {
  commandExistsOnHost,
  openOsPathInTerminal,
  type TerminalChild,
  type TerminalHost,
} from "../openInTerminal";

const WINDOWS_ENV = {
  SystemRoot: "C:\\Windows",
  ComSpec: "C:\\Windows\\system32\\cmd.exe",
  LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local",
};
const WT_ALIAS = "C:\\Users\\me\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe";
const SYSTEM_CMD = "C:\\Windows\\System32\\cmd.exe";

function startedChild(): TerminalChild {
  return {
    unref: vi.fn(),
    on(event, listener) {
      if (event === "spawn") listener();
    },
  };
}

function failingChild(): TerminalChild {
  return {
    unref: vi.fn(),
    on(event, listener) {
      if (event === "error") listener(new Error("ENOENT"));
    },
  };
}

function host(overrides: Partial<TerminalHost> & Pick<TerminalHost, "platform">): TerminalHost {
  return {
    env: {},
    commandExists: () => false,
    spawn: vi.fn(() => startedChild()),
    ...overrides,
  };
}

const existingDir = {
  existsSync: () => true,
  statSync: () => ({ isDirectory: () => true }),
};

describe("openOsPathInTerminal", () => {
  it("opens macOS Terminal.app at the folder", async () => {
    const spawn = vi.fn(() => startedChild());
    await openOsPathInTerminal(
      "/workspace/Notes",
      existingDir,
      host({ platform: "darwin", spawn }),
    );
    expect(spawn).toHaveBeenCalledWith(
      "open",
      ["-a", "Terminal", "/workspace/Notes"],
      expect.objectContaining({ cwd: "/workspace/Notes", detached: true }),
    );
  });

  it("prefers Windows Terminal by its app alias, started in System32 with the folder in -d", async () => {
    const spawn = vi.fn(() => startedChild());
    await openOsPathInTerminal(
      "C:\\workspace\\Notes",
      existingDir,
      host({
        platform: "win32",
        env: WINDOWS_ENV,
        commandExists: (command) => command === WT_ALIAS,
        spawn,
      }),
    );
    expect(spawn).toHaveBeenCalledWith(
      WT_ALIAS,
      ["-d", "C:\\workspace\\Notes"],
      expect.objectContaining({ cwd: "C:\\Windows\\System32" }),
    );
  });

  it("opens a folder whose path holds ; in cmd, never in Windows Terminal", async () => {
    const spawn = vi.fn(() => startedChild());
    await openOsPathInTerminal(
      "C:\\vaults\\docs;calc",
      existingDir,
      host({
        platform: "win32",
        env: WINDOWS_ENV,
        commandExists: (command) => command === WT_ALIAS,
        spawn,
      }),
    );
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn).toHaveBeenCalledWith(
      "C:\\Windows\\system32\\cmd.exe",
      ["/c", "start", "", SYSTEM_CMD],
      expect.objectContaining({ cwd: "C:\\vaults\\docs;calc" }),
    );
  });

  it("starts cmd.exe by full path with cwd set and does not put the path on the command line", async () => {
    const spawn = vi.fn(() => startedChild());
    await openOsPathInTerminal(
      "C:\\vaults\\notes&calc",
      existingDir,
      host({ platform: "win32", env: WINDOWS_ENV, spawn }),
    );
    expect(spawn).toHaveBeenCalledWith(
      "C:\\Windows\\system32\\cmd.exe",
      ["/c", "start", "", SYSTEM_CMD],
      expect.objectContaining({ cwd: "C:\\vaults\\notes&calc", windowsHide: false }),
    );
  });

  it("falls through to cmd when wt fails to spawn", async () => {
    const spawn = vi.fn((command: string) =>
      command === WT_ALIAS ? failingChild() : startedChild(),
    );
    await openOsPathInTerminal(
      "C:\\workspace\\Notes",
      existingDir,
      host({
        platform: "win32",
        env: WINDOWS_ENV,
        commandExists: (command) => command === WT_ALIAS,
        spawn,
      }),
    );
    expect(spawn).toHaveBeenNthCalledWith(
      1,
      WT_ALIAS,
      ["-d", "C:\\workspace\\Notes"],
      expect.anything(),
    );
    expect(spawn).toHaveBeenNthCalledWith(
      2,
      "C:\\Windows\\system32\\cmd.exe",
      ["/c", "start", "", SYSTEM_CMD],
      expect.anything(),
    );
  });

  it("starts System32's cmd.exe when ComSpec is not a full path", async () => {
    const spawn = vi.fn(() => startedChild());
    await openOsPathInTerminal(
      "C:\\workspace\\Notes",
      existingDir,
      host({ platform: "win32", env: { SystemRoot: "C:\\Windows", ComSpec: "cmd.exe" }, spawn }),
    );
    expect(spawn).toHaveBeenCalledWith(
      SYSTEM_CMD,
      ["/c", "start", "", SYSTEM_CMD],
      expect.anything(),
    );
  });

  it("starts nothing by bare name when the Windows folders are not full paths", async () => {
    const spawn = vi.fn(() => startedChild());
    const commandExists = vi.fn(() => true);
    await expect(
      openOsPathInTerminal(
        "C:\\workspace\\Notes",
        existingDir,
        host({
          platform: "win32",
          env: { SystemRoot: "Windows", ComSpec: "cmd.exe", LOCALAPPDATA: "AppData" },
          commandExists,
          spawn,
        }),
      ),
    ).rejects.toThrow(/open_terminal_failed/);
    expect(commandExists).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it("starts the terminal with the host's environment", async () => {
    const spawn = vi.fn(() => startedChild());
    const env = { PATH: "/usr/bin:/bin", TMPDIR: "/var/tmp" };
    await openOsPathInTerminal(
      "/workspace/Notes",
      existingDir,
      host({ platform: "linux", env, commandExists: (command) => command === "kgx", spawn }),
    );
    expect(spawn).toHaveBeenCalledWith(
      "kgx",
      ["--working-directory", "/workspace/Notes"],
      expect.objectContaining({ cwd: "/workspace/Notes", env }),
    );
  });

  it("uses $TERMINAL on Linux before gnome-terminal", async () => {
    const spawn = vi.fn(() => startedChild());
    await openOsPathInTerminal(
      "/workspace/Notes",
      existingDir,
      host({
        platform: "linux",
        env: { TERMINAL: "kitty" },
        commandExists: (command) => command === "kitty" || command === "gnome-terminal",
        spawn,
      }),
    );
    expect(spawn).toHaveBeenCalledWith(
      "kitty",
      ["--directory", "/workspace/Notes"],
      expect.objectContaining({ cwd: "/workspace/Notes" }),
    );
  });

  it("tries the next Linux terminal when the first spawn fails", async () => {
    const spawn = vi.fn((command: string) =>
      command === "xdg-terminal-exec" ? failingChild() : startedChild(),
    );
    await openOsPathInTerminal(
      "/workspace/Notes",
      existingDir,
      host({
        platform: "linux",
        commandExists: (command) => command === "xdg-terminal-exec" || command === "kgx",
        spawn,
      }),
    );
    expect(spawn).toHaveBeenNthCalledWith(
      1,
      "xdg-terminal-exec",
      ["--dir=/workspace/Notes"],
      expect.anything(),
    );
    expect(spawn).toHaveBeenNthCalledWith(
      2,
      "kgx",
      ["--working-directory", "/workspace/Notes"],
      expect.anything(),
    );
  });

  it("uses xdg-terminal-exec when present", async () => {
    const spawn = vi.fn(() => startedChild());
    await openOsPathInTerminal(
      "/workspace/Notes",
      existingDir,
      host({
        platform: "linux",
        commandExists: (command) => command === "xdg-terminal-exec",
        spawn,
      }),
    );
    expect(spawn).toHaveBeenCalledWith(
      "xdg-terminal-exec",
      ["--dir=/workspace/Notes"],
      expect.anything(),
    );
  });

  it("cds into the parent folder when the selection is a file", async () => {
    const spawn = vi.fn(() => startedChild());
    await openOsPathInTerminal(
      "/workspace/Notes/a.txt",
      {
        existsSync: () => true,
        statSync: () => ({ isDirectory: () => false }),
      },
      host({
        platform: "linux",
        commandExists: (command) => command === "xterm",
        spawn,
      }),
    );
    expect(spawn).toHaveBeenCalledWith(
      "xterm",
      [],
      expect.objectContaining({ cwd: "/workspace/Notes" }),
    );
  });

  it("errors when no Linux terminal is available", async () => {
    await expect(
      openOsPathInTerminal("/workspace/Notes", existingDir, host({ platform: "linux" })),
    ).rejects.toThrow(/open_terminal_failed/);
  });

  it("errors when every Linux candidate fails to spawn", async () => {
    await expect(
      openOsPathInTerminal(
        "/workspace/Notes",
        existingDir,
        host({
          platform: "linux",
          commandExists: (command) => command === "xterm",
          spawn: vi.fn(() => failingChild()),
        }),
      ),
    ).rejects.toThrow(/open_terminal_failed/);
  });

  it("rejects relative paths", async () => {
    await expect(
      openOsPathInTerminal("Notes", existingDir, host({ platform: "linux" })),
    ).rejects.toThrow(/open_terminal_failed/);
  });
});

describe("commandExistsOnHost", () => {
  it("looks up no bare name on Windows", () => {
    expect(commandExistsOnHost("wt", "win32", {})).toBe(false);
  });
});
