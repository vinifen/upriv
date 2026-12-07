import path from "node:path";
import { pathToFileURL } from "node:url";
import { resolveSystemBinary } from "./ensureFuse";
import type { RevealShell } from "./revealInFileManager";

/**
 * Opens a folder, shows a file in its folder, or opens a link, in the apps the
 * person's desktop chose. Electron's `shell` is one.
 */
export type SystemOpener = RevealShell & {
  openExternal(url: string): Promise<void>;
};

export type OpenerSpawnOptions = {
  env: NodeJS.ProcessEnv;
  detached: true;
  stdio: "ignore";
};

export type OpenerChild = {
  unref(): void;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "spawn", listener: () => void): unknown;
  on(event: "exit", listener: (code: number | null) => void): unknown;
};

export type OpenerHost = {
  /** The environment of what Upriv opens (`terminalEnv`). */
  env: NodeJS.ProcessEnv;
  canExecute(file: string): boolean;
  spawn(command: string, args: readonly string[], options: OpenerSpawnOptions): OpenerChild;
};

/**
 * A Linux run from the AppImage: AppRun names its folder in `APPDIR`. Its
 * environment (the run's own TMPDIR, extract-and-run, the AppImage's
 * libraries first in the search lists) must not reach an app Upriv opens.
 */
export function runsFromAppImage(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): boolean {
  return platform === "linux" && env.APPDIR !== undefined;
}

/**
 * Electron's `shell`, or on a Linux run from the AppImage the system's own
 * tools started with `host.env` (`appImageOpener`).
 */
export function systemOpener(
  shell: SystemOpener,
  host: OpenerHost,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): SystemOpener {
  return runsFromAppImage(env, platform) ? appImageOpener(host, shell) : shell;
}

/** A GVariant `as` in text form, each string quoted and escaped. */
export function gvariantStrings(values: readonly string[]): string {
  const quoted = values.map((value) => `'${value.replace(/[\\']/g, (char) => `\\${char}`)}'`);
  return `[${quoted.join(", ")}]`;
}

/** Answers once `child` started; fails when it cannot start. It runs on alone. */
function started(child: OpenerChild): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
    child.on("spawn", () => {
      if (settled) return;
      settled = true;
      child.unref();
      resolve();
    });
  });
}

/** Answers `child`'s exit code; fails when it cannot start. */
function exited(child: OpenerChild): Promise<number | null> {
  return new Promise((resolve, reject) => {
    let settled = false;
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
    child.on("exit", (code) => {
      if (settled) return;
      settled = true;
      resolve(code);
    });
  });
}

/**
 * Opens with the system's `xdg-open`, never one an AppImage folder or a PATH
 * entry holds, and shows a file in its folder over the session bus
 * (`org.freedesktop.FileManager1.ShowItems` through the system's `gdbus`):
 * the bus starts the file manager in its own environment, and a bus with no
 * file manager on it opens the file's folder instead. Each tool runs
 * detached, with `host.env`. A system without the tool a call needs hands
 * that call to `fallback`. Paths are absolute and links come through the
 * allowlist (`externalNavigationUrl`), so no operand reads as an option.
 */
export function appImageOpener(host: OpenerHost, fallback: SystemOpener): SystemOpener {
  const start = (name: string, args: readonly string[]): OpenerChild | null => {
    const binary = resolveSystemBinary(name, host.canExecute);
    if (!binary) return null;
    return host.spawn(binary, args, { env: host.env, detached: true, stdio: "ignore" });
  };

  const openPath = async (target: string): Promise<string> => {
    const child = start("xdg-open", [target]);
    if (!child) return fallback.openPath(target);
    try {
      const code = await exited(child);
      return code === 0 ? "" : `xdg-open exited with ${code ?? "a signal"}`;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  };

  const showItemInFolder = async (target: string): Promise<void> => {
    const bus = start("gdbus", [
      "call",
      "--session",
      "--dest",
      "org.freedesktop.FileManager1",
      "--object-path",
      "/org/freedesktop/FileManager1",
      "--method",
      "org.freedesktop.FileManager1.ShowItems",
      gvariantStrings([pathToFileURL(target).href]),
      '""',
    ]);
    if (bus && (await exited(bus).catch(() => null)) === 0) return;
    if (!resolveSystemBinary("xdg-open", host.canExecute)) {
      await fallback.showItemInFolder(target);
      return;
    }
    const error = await openPath(path.posix.dirname(target));
    if (error) throw new Error(`open_path_failed: ${error}`);
  };

  const openExternal = async (url: string): Promise<void> => {
    const child = start("xdg-open", [url]);
    if (!child) {
      await fallback.openExternal(url);
      return;
    }
    await started(child);
  };

  return { openPath, showItemInFolder, openExternal };
}
