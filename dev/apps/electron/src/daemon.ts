import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { app } from "electron";
import { cleanPathList, hostTmpdir } from "./childEnv";
import {
  DEFAULT_RPC_TIMEOUT_MS,
  SHUTDOWN_METHOD,
  SHUTDOWN_NOW_TIMEOUT_MS,
  STARTUP_TIMEOUT_MS,
  DaemonRpcError,
  parseDaemonStdoutLine,
  rpcTimeoutErrorMessage,
  shouldArmRpcTimeout,
  stdoutBufferExceeded,
  type RpcErrorBody,
} from "./daemonProtocol";
import { packagedVaultHome, relocateInstallDirVault } from "./installVaultHome";

type WireOutReady = { type: "ready" };
type WireOutResponse = {
  type: "response";
  id: number;
  ok: boolean;
  result?: unknown;
  error?: RpcErrorBody;
};
type WireOutEvent = { type: "event"; name: string; payload: unknown };
type WireOutMessage = WireOutReady | WireOutResponse | WireOutEvent;

type PendingRequest = {
  line: string | null;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  /** `null` when `timeoutMs <= 0` (no deadline). */
  timer: ReturnType<typeof setTimeout> | null;
};

export interface DaemonConnection {
  process: ChildProcess;
  nextRequestId: number;
  pending: Map<number, PendingRequest>;
  eventListeners: Set<(name: string, payload: unknown) => void>;
  alive: boolean;
  /** Serializes stdin writes so concurrent RPCs never interleave NDJSON. */
  writeChain: Promise<void>;
}

let exitAfterReadyHandler: (() => void) | null = null;

export function setDaemonExitHandler(handler: (() => void) | null): void {
  exitAfterReadyHandler = handler;
}

function resolveDaemonBinary(): string {
  const binName = process.platform === "win32" ? "upriv-daemon.exe" : "upriv-daemon";
  if (app.isPackaged) {
    return path.join(process.resourcesPath, "bin", binName);
  }
  const devBinary = path.join(__dirname, "../../../target/debug", binName);
  if (fs.existsSync(devBinary)) {
    return devBinary;
  }
  return path.join(__dirname, "../../../target/release", binName);
}

/** Dev workspace (`…/upriv/dev`) — Electron `dist/` → `../../..`. */
function resolveDevDefaultDataFolderAnchor(): string {
  const anchor = path.resolve(__dirname, "../../..");
  if (!fs.existsSync(anchor)) {
    console.warn(
      `[upriv-daemon] UPRIV_DEFAULT_DATA_FOLDER_ANCHOR candidate missing: ${anchor} (check tsc outDir layout)`,
    );
  }
  return anchor;
}

/** Best-effort remove leftover `.upriv-write-probe-*` (e.g. after kill -9 mid-probe). */
function cleanupWriteProbes(dir: string): void {
  try {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return;
    for (const name of fs.readdirSync(dir)) {
      if (!name.startsWith(".upriv-write-probe-")) continue;
      try {
        fs.unlinkSync(path.join(dir, name));
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
}

/** True when we can create a file in `dir` (not just `W_OK` — covers `/opt` etc.). */
function isDirWritable(dir: string): boolean {
  let probe: string | undefined;
  try {
    if (!fs.existsSync(dir)) return false;
    probe = path.join(dir, `.upriv-write-probe-${process.pid}-${Date.now()}`);
    fs.writeFileSync(probe, "");
    return true;
  } catch {
    return false;
  } finally {
    if (probe) {
      try {
        fs.unlinkSync(probe);
      } catch {
        // Leftovers cleaned by cleanupWriteProbes on next start.
      }
    }
  }
}

/** True when `$APPIMAGE` names an existing file (AppImageKit). Spoofed values ignored. */
function isRealAppImageEnv(): boolean {
  return existingFileDirectory(process.env.APPIMAGE) !== null;
}

/** Directory of an existing absolute file, or null. Used for the portable download path. */
function existingFileDirectory(file: string | undefined): string | null {
  const trimmed = file?.trim() ?? "";
  if (!path.isAbsolute(trimmed)) return null;
  try {
    if (fs.existsSync(trimmed) && fs.statSync(trimmed).isFile()) {
      return path.dirname(trimmed);
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * User-owned app home when the install/portable folder is not writable
 * (`.deb` → `/opt`, Program Files, etc.).
 */
function resolveUserDataAppHome(): string {
  if (process.platform === "win32") {
    const local = process.env.LOCALAPPDATA;
    if (local) return path.join(local, "Upriv");
    return app.getPath("userData");
  }
  if (process.platform === "darwin") {
    const home = process.env.HOME;
    if (home) return path.join(home, "Library", "Application Support", "Upriv");
    return app.getPath("userData");
  }
  const xdg = process.env.XDG_DATA_HOME;
  if (xdg) return path.join(xdg, "upriv");
  const home = process.env.HOME;
  if (home) return path.join(home, ".local", "share", "upriv");
  return app.getPath("userData");
}

/** Prefer portable/install dir when writable; else XDG / LocalAppData / Application Support.
 * Path-only — does not create the directory (Rust creates on first alias/settings write).
 */
function resolveWritableAppHome(candidate: string): string {
  if (isDirWritable(candidate)) return candidate;
  return resolveUserDataAppHome();
}

function daemonEnv(): NodeJS.ProcessEnv {
  const keys = [
    "HOME",
    "USER",
    "USERNAME",
    "LANG",
    "LC_ALL",
    "TEMP",
    "TMP",
    "UPRIV_DATA_FOLDER",
    "UPRIV_DEFAULT_DATA_FOLDER_ANCHOR",
    "UPRIV_DISTRIBUTION",
    // AppImageKit — portable root is beside the .AppImage file, not the FUSE mount.
    "APPIMAGE",
    // Portable wrapper path. The runtime rewrites APPIMAGE to the cache extract.
    "UPRIV_PORTABLE_FILE",
    // electron-builder Windows portable — stable dir of the .exe (not %TEMP% extract).
    "PORTABLE_EXECUTABLE_DIR",
    "PORTABLE_EXECUTABLE_FILE",
  ] as const;
  const env: NodeJS.ProcessEnv = {};
  for (const key of keys) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  // fuser finds `fusermount3` through PATH. An empty or relative entry, or one
  // of the AppImage's own folders, is not where a system tool lives.
  const searchPath = process.env.PATH;
  if (searchPath !== undefined) {
    const kept =
      process.platform === "win32" ? searchPath : cleanPathList(searchPath, process.env.APPDIR);
    if (kept) env.PATH = kept;
  }
  const tmpdir = hostTmpdir(process.env);
  if (tmpdir !== undefined) env.TMPDIR = tmpdir;

  if (process.platform === "win32") {
    for (const key of [
      "SYSTEMROOT",
      "WINDIR",
      "LOCALAPPDATA",
      "USERPROFILE",
      "APPDATA",
      "COMSPEC",
      "PATHEXT",
      "ProgramData",
    ] as const) {
      const value = process.env[key];
      if (value !== undefined) env[key] = value;
    }
  }

  if (process.platform === "linux" || process.platform === "darwin") {
    for (const key of [
      "XDG_RUNTIME_DIR",
      "XDG_CONFIG_HOME",
      "XDG_DATA_HOME",
      "XDG_DOCUMENTS_DIR",
    ] as const) {
      const value = process.env[key];
      if (value !== undefined) env[key] = value;
    }
  }
  if (process.platform === "linux") {
    // The sensitive clipboard reaches the desktop's display: Wayland's
    // data-control where the compositor has it, X11 (or XWayland) otherwise.
    // A WAYLAND_DISPLAY that is a name, as it usually is, is a socket in
    // XDG_RUNTIME_DIR.
    for (const key of ["DISPLAY", "XAUTHORITY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR"] as const) {
      const value = process.env[key];
      if (value !== undefined) env[key] = value;
    }
  }
  // The daemon gets no LD_LIBRARY_PATH or DYLD_LIBRARY_PATH: it links only
  // system libraries and opens `libupriv_fuse.so` by its full path beside itself.

  const isDev = process.argv.includes("--dev") || process.env.UPRIV_DEV === "1";
  if (!app.isPackaged) {
    // Unpackaged (dev or `electron .`): always pin app home so resolve is strict
    // and cannot walk into sibling trees.
    if (isDev) {
      env.UPRIV_DEV = "1";
    }
    env.UPRIV_DISTRIBUTION = "dev";
    if (!env.UPRIV_DEFAULT_DATA_FOLDER_ANCHOR) {
      env.UPRIV_DEFAULT_DATA_FOLDER_ANCHOR = resolveDevDefaultDataFolderAnchor();
    }
  } else if (!env.UPRIV_DEFAULT_DATA_FOLDER_ANCHOR) {
    // App home owns `.upriv-data-folders.toml` (the data folder list) and is Default for every
    // distribution. Distribution only affects UI copy and how Default is searched.

    // macOS packaged: always installed (Application Support). No portable-beside-.app.
    if (process.platform === "darwin") {
      env.UPRIV_DISTRIBUTION = "installed";
      env.UPRIV_DEFAULT_DATA_FOLDER_ANCHOR = resolveUserDataAppHome();
      cleanupWriteProbes(env.UPRIV_DEFAULT_DATA_FOLDER_ANCHOR);
    } else {
      let candidate: string;
      const portableDir = process.env.PORTABLE_EXECUTABLE_DIR?.trim();
      const portableFileDir = existingFileDirectory(process.env.UPRIV_PORTABLE_FILE);
      if (process.platform === "win32" && portableDir) {
        // electron-builder portable: exe may run from %TEMP%; this env is the stable folder.
        candidate = portableDir;
      } else if (portableFileDir) {
        // The launcher records the downloaded file. APPIMAGE then points at the cache copy.
        candidate = portableFileDir;
      } else if (isRealAppImageEnv()) {
        // `$APPIMAGE` is the real file on disk; `current_exe` is under /tmp/.mount_*.
        candidate = path.dirname(process.env.APPIMAGE as string);
      } else {
        candidate = path.dirname(app.getPath("exe"));
      }
      const homeKind = packagedVaultHome({
        platform: process.platform,
        portableExecutableDir: portableDir,
        appImageFile: isRealAppImageEnv(),
        portableFile: portableFileDir !== null,
      });
      if (homeKind === "portable") {
        cleanupWriteProbes(candidate);
        // AppImage and the portable exe keep the data folder beside the program
        // when that folder is writable. A read-only folder falls back to user data.
        env.UPRIV_DISTRIBUTION = "portable";
        env.UPRIV_DEFAULT_DATA_FOLDER_ANCHOR = resolveWritableAppHome(candidate);
        cleanupWriteProbes(env.UPRIV_DEFAULT_DATA_FOLDER_ANCHOR);
      } else {
        // NSIS, .deb, and any other packaged install. A writable per-user
        // install directory is still an install: uninstall deletes it, so the
        // data folder is the OS user-data directory.
        const userData = resolveUserDataAppHome();
        const relocated =
          process.platform === "win32"
            ? relocateInstallDirVault(candidate, userData)
            : { anchor: userData, notice: null, noticePath: null };
        env.UPRIV_DISTRIBUTION =
          path.resolve(relocated.anchor) === path.resolve(userData) ? "installed" : "portable";
        env.UPRIV_DEFAULT_DATA_FOLDER_ANCHOR = relocated.anchor;
        if (relocated.notice && relocated.noticePath) {
          env.UPRIV_VAULT_RELOCATE_NOTICE = relocated.notice;
          env.UPRIV_VAULT_RELOCATE_PATH = relocated.noticePath;
        }
        cleanupWriteProbes(env.UPRIV_DEFAULT_DATA_FOLDER_ANCHOR);
      }
    }
  } else if (!env.UPRIV_DISTRIBUTION) {
    // Anchor already set (CI / launcher) without an explicit distribution.
    // Portable is the product default (USB/HD-first). Only mark installed when the
    // anchor already matches the OS user-data home (installed-like layout).
    const userData = resolveUserDataAppHome();
    const anchor = path.resolve(env.UPRIV_DEFAULT_DATA_FOLDER_ANCHOR);
    env.UPRIV_DISTRIBUTION = anchor === path.resolve(userData) ? "installed" : "portable";
    cleanupWriteProbes(env.UPRIV_DEFAULT_DATA_FOLDER_ANCHOR);
  }
  return env;
}

/** Write one NDJSON line, resolving once flushed (respects backpressure). */
function writeLine(connection: DaemonConnection, line: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const stdin = connection.process.stdin;
    if (!stdin?.writable) {
      reject(new Error("upriv-daemon stdin is not writable"));
      return;
    }
    stdin.write(`${line}\n`, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function dispatchWireMessage(connection: DaemonConnection, message: WireOutMessage): void {
  if (message.type === "ready") {
    return;
  }

  if (message.type === "response") {
    const pending = connection.pending.get(message.id);
    if (!pending) return;
    if (pending.timer != null) clearTimeout(pending.timer);
    connection.pending.delete(message.id);
    if (message.ok) {
      pending.resolve(message.result);
    } else {
      pending.reject(new DaemonRpcError(message.error, "daemon RPC failed"));
    }
    return;
  }

  for (const listener of connection.eventListeners) {
    listener(message.name, message.payload);
  }
}

function rejectAllPending(connection: DaemonConnection, error: Error): void {
  for (const pending of connection.pending.values()) {
    if (pending.timer != null) clearTimeout(pending.timer);
    pending.reject(error);
  }
  connection.pending.clear();
}

function markDaemonDead(connection: DaemonConnection, error: Error): void {
  if (!connection.alive) return;
  connection.alive = false;
  rejectAllPending(connection, error);
  exitAfterReadyHandler?.();
}

export async function startDaemon(): Promise<DaemonConnection> {
  const binary = resolveDaemonBinary();
  if (!fs.existsSync(binary)) {
    throw new Error(`upriv-daemon not found at ${binary}. Run: cargo build -p upriv-daemon`);
  }

  const child = spawn(binary, [], {
    // Its own folder, never the folder Upriv was started from.
    cwd: path.dirname(binary),
    stdio: ["pipe", "pipe", "pipe"],
    env: daemonEnv(),
  });

  const connection: DaemonConnection = {
    process: child,
    nextRequestId: 1,
    pending: new Map(),
    eventListeners: new Set(),
    alive: true,
    writeChain: Promise.resolve(),
  };

  let buffer = "";
  let startupTimeout: ReturnType<typeof setTimeout> | undefined;

  return new Promise<DaemonConnection>((resolve, reject) => {
    let settled = false;

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      if (startupTimeout) clearTimeout(startupTimeout);
      connection.alive = false;
      rejectAllPending(connection, error);
      child.kill();
      reject(error);
    };

    const handleLine = (line: string) => {
      const parsed = parseDaemonStdoutLine(line);
      if (parsed == null) {
        if (line.trim()) {
          console.error("[upriv-daemon] invalid stdout message");
        }
        return;
      }
      const message = parsed as WireOutMessage;

      if (!settled && message.type === "ready") {
        settled = true;
        if (startupTimeout) clearTimeout(startupTimeout);
        resolve(connection);
        return;
      }

      dispatchWireMessage(connection, message);
    };

    // `setEncoding("utf8")` keeps a StringDecoder across chunks so a multibyte
    // UTF-8 sequence split on a 64 KiB pipe boundary is not replaced with U+FFFD.
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      buffer += chunk;
      if (stdoutBufferExceeded(buffer.length)) {
        console.error("[upriv-daemon] stdout line exceeded max buffer; discarding");
        buffer = "";
        return;
      }
      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex >= 0) {
        const line = buffer.slice(0, newlineIndex).trim();
        buffer = buffer.slice(newlineIndex + 1);
        newlineIndex = buffer.indexOf("\n");
        handleLine(line);
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      console.error("[upriv-daemon]", chunk.toString().trimEnd());
    });

    child.on("error", fail);
    child.on("exit", (code) => {
      const error = new Error(`upriv-daemon exited (code ${code ?? "?"})`);
      if (!settled) {
        fail(error);
        return;
      }
      markDaemonDead(connection, error);
    });

    startupTimeout = setTimeout(
      () => fail(new Error("upriv-daemon startup timeout")),
      STARTUP_TIMEOUT_MS,
    );
  });
}

/** How long a daemon that answered `app_shutdown` gets to leave once stdin ends. */
const DAEMON_EXIT_GRACE_MS = 5_000;

/**
 * Quit the daemon. `app_shutdown` closes every vault, the Close now way with
 * `now`. A normal quit has no deadline: `hurryDaemonShutdown` is its stop.
 * stdin ends after the reply, and the daemon leaves once its lanes finish.
 */
export async function stopDaemon(
  connection: DaemonConnection | null,
  options?: { now?: boolean },
): Promise<void> {
  if (!connection?.alive) return;

  const now = options?.now === true;
  try {
    await daemonRpc(connection, SHUTDOWN_METHOD, { now }, now ? SHUTDOWN_NOW_TIMEOUT_MS : 0);
  } catch {
    // Daemon may already be stopping, or Close now ran out of time.
  }
  await endDaemon(connection, DAEMON_EXIT_GRACE_MS);
}

/**
 * Close now during a normal quit: the `app_shutdown` already running stops
 * every job and finishes its closes without backups. The daemon answers this
 * second call at once.
 */
export async function hurryDaemonShutdown(connection: DaemonConnection | null): Promise<void> {
  if (!connection?.alive) return;
  try {
    await daemonRpc(connection, SHUTDOWN_METHOD, { now: true }, SHUTDOWN_NOW_TIMEOUT_MS);
  } catch {
    // The quit already ended.
  }
}

/** Stop a daemon that did not finish in time. The next launch recovers what it left. */
export async function killDaemon(connection: DaemonConnection | null): Promise<void> {
  if (!connection) return;
  await endDaemon(connection, 0);
}

async function endDaemon(connection: DaemonConnection, graceMs: number): Promise<void> {
  rejectAllPending(connection, new Error("upriv-daemon stopped"));
  connection.alive = false;
  connection.process.stdin?.end();

  const hasExited = () =>
    connection.process.exitCode !== null || connection.process.signalCode !== null;
  const exited = () =>
    new Promise<boolean>((resolve) => {
      if (hasExited()) {
        resolve(true);
        return;
      }
      const timer = setTimeout(() => resolve(hasExited()), graceMs);
      connection.process.once("exit", () => {
        clearTimeout(timer);
        resolve(true);
      });
    });

  if (graceMs > 0 && (await exited())) return;
  if (hasExited()) return;
  connection.process.kill("SIGTERM");
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      if (!hasExited()) connection.process.kill("SIGKILL");
      resolve();
    }, 2_000);
    connection.process.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export async function daemonRpc<T>(
  connection: DaemonConnection,
  method: string,
  params: Record<string, unknown> = {},
  timeoutMs = DEFAULT_RPC_TIMEOUT_MS,
): Promise<T> {
  if (!connection.alive) {
    throw new Error("upriv-daemon is not running");
  }

  const id = connection.nextRequestId++;
  const result = await new Promise<unknown>((resolve, reject) => {
    // Serialize before registering a timer so invalid params leave nothing pending.
    const line = JSON.stringify({ type: "request", id, method, params });
    // `timeoutMs <= 0` = no deadline (same contract as renderer `invoke`).
    const timer = shouldArmRpcTimeout(timeoutMs)
      ? setTimeout(() => {
          connection.pending.delete(id);
          reject(new Error(rpcTimeoutErrorMessage(method)));
        }, timeoutMs)
      : null;

    connection.pending.set(id, { resolve, reject, timer, line });
    // Queue only the id. A timeout or disconnect drops unsent data immediately.
    connection.writeChain = connection.writeChain
      .then(() => {
        const pending = connection.pending.get(id);
        if (!pending?.line) return;
        const request = pending.line;
        pending.line = null;
        return writeLine(connection, request);
      })
      .catch((error: unknown) => {
        if (timer != null) clearTimeout(timer);
        connection.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      });
  });

  return result as T;
}

export function connectDaemonEvents(
  connection: DaemonConnection,
  onEvent: (name: string, payload: unknown) => void,
): () => void {
  connection.eventListeners.add(onEvent);
  return () => {
    connection.eventListeners.delete(onEvent);
  };
}
