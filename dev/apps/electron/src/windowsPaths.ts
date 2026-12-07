import path from "node:path";

/*
 * Windows looks for a program named without a folder in the folder of the
 * program that starts it, and in the current folder, before `PATH`. Upriv
 * starts the system's programs by full paths built from the environment's
 * system folders, so a file dropped in either folder never runs in their place.
 */

/** A drive (`C:\…`) or UNC (`\\server\share\…`) path: no current folder or drive changes it. */
export function isFullWindowsPath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || /^[\\/]{2}[^\\/]/.test(value);
}

/** `name` in `env`, in any case, when it holds a full path; otherwise null. */
export function windowsEnvPath(env: NodeJS.ProcessEnv, name: string): string | null {
  const wanted = name.toLowerCase();
  const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === wanted);
  const value = key === undefined ? "" : (env[key]?.trim() ?? "");
  return isFullWindowsPath(value) ? value : null;
}

/** `parts` under System32 of `SystemRoot` (or `windir`); null when neither is a full path. */
export function windowsSystem32Path(env: NodeJS.ProcessEnv, ...parts: string[]): string | null {
  const root = windowsEnvPath(env, "SystemRoot") ?? windowsEnvPath(env, "windir");
  return root === null ? null : path.win32.join(root, "System32", ...parts);
}
