import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { terminalEnv } from "./childEnv";
import { resolveExistingOsDirectory, type RevealFs } from "./revealInFileManager";
import { windowsEnvPath, windowsSystem32Path } from "./windowsPaths";

export type TerminalSpawnOptions = {
  cwd: string;
  env: NodeJS.ProcessEnv;
  detached: true;
  stdio: "ignore";
  windowsHide: false;
};

export type TerminalChild = {
  unref(): void;
  on(event: "error" | "spawn", listener: (error?: Error) => void): void;
};

export type TerminalHost = {
  platform: NodeJS.Platform;
  /** The environment the terminal gets. */
  env: NodeJS.ProcessEnv;
  commandExists(command: string): boolean;
  spawn(command: string, args: readonly string[], options: TerminalSpawnOptions): TerminalChild;
};

type LinuxTerminal = {
  command: string;
  args: (dir: string) => readonly string[];
};

const LINUX_TERMINALS: readonly LinuxTerminal[] = [
  { command: "xdg-terminal-exec", args: (dir) => [`--dir=${dir}`] },
  { command: "kgx", args: (dir) => ["--working-directory", dir] },
  { command: "gnome-terminal", args: (dir) => ["--working-directory", dir] },
  { command: "konsole", args: (dir) => ["--workdir", dir] },
  { command: "xfce4-terminal", args: (dir) => [`--working-directory=${dir}`] },
  { command: "mate-terminal", args: (dir) => [`--working-directory=${dir}`] },
  { command: "tilix", args: (dir) => [`--working-directory=${dir}`] },
  { command: "terminator", args: (dir) => [`--working-directory=${dir}`] },
  { command: "kitty", args: (dir) => ["--directory", dir] },
  { command: "alacritty", args: (dir) => ["--working-directory", dir] },
  { command: "wezterm", args: (dir) => ["start", "--cwd", dir] },
  { command: "lxterminal", args: (dir) => [`--working-directory=${dir}`] },
  { command: "qterminal", args: (dir) => ["--workdir", dir] },
  { command: "deepin-terminal", args: (dir) => ["--work-directory", dir] },
  { command: "terminology", args: (dir) => ["-d", dir] },
  { command: "x-terminal-emulator", args: () => [] },
  { command: "xterm", args: () => [] },
];

const SPAWN_OPTIONS = (cwd: string, env: NodeJS.ProcessEnv): TerminalSpawnOptions => ({
  cwd,
  env,
  detached: true,
  stdio: "ignore",
  windowsHide: false,
});

function terminalFailed(detail: string): Error {
  return new Error(`open_terminal_failed: ${detail}`);
}

function commandBaseName(command: string): string {
  return path.basename(command).replace(/\.exe$/i, "");
}

function linuxSpecFor(command: string): LinuxTerminal | undefined {
  const name = commandBaseName(command);
  return LINUX_TERMINALS.find((entry) => entry.command === name);
}

function launch(
  host: TerminalHost,
  command: string,
  args: readonly string[],
  cwd: string,
): Promise<void> {
  const child = host.spawn(command, args, SPAWN_OPTIONS(cwd, host.env));
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      if (error) {
        reject(error);
        return;
      }
      child.unref();
      resolve();
    };
    child.on("error", (error) => finish(error ?? new Error("spawn failed")));
    child.on("spawn", () => finish());
  });
}

async function openLinuxTerminal(dir: string, host: TerminalHost): Promise<void> {
  const preferred = host.env.TERMINAL?.trim();
  const tried = new Set<string>();
  const candidates: LinuxTerminal[] = [];
  if (preferred) {
    const known = linuxSpecFor(preferred);
    candidates.push(known ?? { command: preferred, args: () => [] });
  }
  candidates.push(...LINUX_TERMINALS);

  for (const spec of candidates) {
    const key = spec.command;
    if (tried.has(key)) continue;
    tried.add(key);
    if (!host.commandExists(spec.command)) continue;
    try {
      await launch(host, spec.command, spec.args(dir), dir);
      return;
    } catch {
      /* try the next terminal */
    }
  }
  throw terminalFailed("no terminal emulator found");
}

async function openMacTerminal(dir: string, host: TerminalHost): Promise<void> {
  await launch(host, "open", ["-a", "Terminal", dir], dir);
}

/** Windows Terminal's app alias in the user's WindowsApps folder: the one `wt.exe` Upriv starts. */
function windowsTerminalPath(env: NodeJS.ProcessEnv): string | null {
  const local = windowsEnvPath(env, "LOCALAPPDATA");
  return local === null ? null : path.win32.join(local, "Microsoft", "WindowsApps", "wt.exe");
}

/**
 * Windows Terminal, then cmd, each by its full path, never by name.
 *
 * Windows Terminal reads a `;` anywhere in its arguments as the start of
 * another command, and its escape `\;` keeps the backslash in the path, so a
 * folder whose path holds `;` opens in cmd. Windows Terminal starts in System32
 * and gets the folder through `-d`: Windows looks for a program named without a
 * folder in the directory Windows Terminal starts in, and the opened folder can
 * hold one.
 */
async function openWindowsTerminal(dir: string, host: TerminalHost): Promise<void> {
  const system32 = windowsSystem32Path(host.env);
  if (system32 === null) throw terminalFailed("the Windows folder is not a full path");
  const wt = windowsTerminalPath(host.env);
  if (wt !== null && !dir.includes(";") && host.commandExists(wt)) {
    try {
      await launch(host, wt, ["-d", dir], system32);
      return;
    } catch {
      /* fall through to cmd */
    }
  }
  const cmd = path.win32.join(system32, "cmd.exe");
  const comspec = windowsEnvPath(host.env, "ComSpec") ?? cmd;
  // cwd is the new console's directory. Do not put `dir` on the cmd command line:
  // cmd re-parses `&` and `%` in an unquoted `/D` path.
  await launch(host, comspec, ["/c", "start", "", cmd], dir);
}

/**
 * Whether `command` can start: a path that exists, or on Linux and macOS a
 * name `which` finds on `env`'s PATH. Windows starts programs by full path only.
 */
export function commandExistsOnHost(
  command: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!command.trim()) return false;
  if (command.includes("/") || command.includes("\\")) {
    return fs.existsSync(command);
  }
  if (platform === "win32") return false;
  try {
    execFileSync("which", [command], { stdio: "ignore", env });
    return true;
  } catch {
    return false;
  }
}

export function createDefaultTerminalHost(): TerminalHost {
  const env = terminalEnv(process.env);
  return {
    platform: process.platform,
    env,
    commandExists: (command) => commandExistsOnHost(command, process.platform, env),
    spawn: (command, args, options) => spawn(command, [...args], options),
  };
}

/**
 * Open a system terminal in `target` (or its parent if `target` is a file).
 * Linux uses `$TERMINAL` when set, then xdg-terminal-exec / common emulators.
 * macOS opens Terminal.app; Windows prefers Windows Terminal, then cmd, each
 * by its full path, and opens a folder whose path holds `;` in cmd.
 */
export async function openOsPathInTerminal(
  target: string,
  disk: RevealFs,
  host: TerminalHost,
): Promise<void> {
  let dir: string;
  try {
    dir = resolveExistingOsDirectory(target, disk, host.platform);
  } catch (error) {
    const detail =
      error instanceof Error
        ? error.message.replace(/^open_path_failed:\s*/, "")
        : "item is not on disk";
    throw terminalFailed(detail);
  }
  if (host.platform === "darwin") {
    await openMacTerminal(dir, host);
    return;
  }
  if (host.platform === "win32") {
    await openWindowsTerminal(dir, host);
    return;
  }
  await openLinuxTerminal(dir, host);
}
