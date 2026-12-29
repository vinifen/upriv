import path from "node:path";
import { ownFontConfig } from "./systemFonts";

/**
 * Search lists, `:` separated, that AppRun extends with entries of its own:
 * `$APPDIR` folders, an empty entry (which names the folder a process is in
 * when it searches), and a relative `./share/`.
 */
const SEARCH_LISTS = ["PATH", "LD_LIBRARY_PATH", "XDG_DATA_DIRS", "GSETTINGS_SCHEMA_DIR"] as const;

/** What the AppImage runtime and the portable launcher add. Each names Upriv's own files. */
const APPIMAGE_KEYS = [
  "APPDIR",
  "APPIMAGE",
  "ARGV0",
  "OWD",
  "APPIMAGE_EXTRACT_AND_RUN",
  "UPRIV_PORTABLE_FILE",
  "UPRIV_HOST_TMPDIR",
] as const;

/**
 * The absolute entries of a `:` list, without those inside `appDir`. An empty
 * or relative entry names the folder a process is in when it searches.
 */
export function cleanPathList(value: string, appDir?: string): string {
  const root =
    appDir !== undefined && path.posix.isAbsolute(appDir) ? path.posix.resolve(appDir) : null;
  return value
    .split(":")
    .filter((entry) => path.posix.isAbsolute(entry))
    .filter((entry) => root === null || root === "/" || !isInside(path.posix.resolve(entry), root))
    .join(":");
}

function isInside(entry: string, root: string): boolean {
  return entry === root || entry.startsWith(`${root}/`);
}

/**
 * Puts each search list of `env` through `cleanPathList`, and removes a list
 * with nothing left.
 *
 * Electron runs it on its own environment at startup: every process Chromium
 * starts later inherits these lists, and xdg-open (Open folder, Show in
 * folder) starts in the folder it opens. A running process's dynamic loader
 * read LD_LIBRARY_PATH when that process started, so Electron's own libraries
 * stay as they are.
 */
export function cleanSearchLists(env: NodeJS.ProcessEnv, appDir?: string): void {
  for (const key of SEARCH_LISTS) {
    const value = env[key];
    if (value === undefined) continue;
    const cleaned = cleanPathList(value, appDir);
    if (cleaned) env[key] = cleaned;
    else delete env[key];
  }
}

/**
 * The TMPDIR of a process Upriv starts. In a portable launcher's run, TMPDIR
 * is that run's own folder, removed when Upriv quits, and the host's value is
 * `UPRIV_HOST_TMPDIR` (absent when the host had none).
 */
export function hostTmpdir(env: NodeJS.ProcessEnv): string | undefined {
  return env.UPRIV_PORTABLE_FILE === undefined ? env.TMPDIR : env.UPRIV_HOST_TMPDIR;
}

/** Exact keys added by npm when running Electron in dev (`npm run --prefix`). */
const NPM_RUNNER_KEYS = new Set(["npm_command", "npm_execpath", "npm_node_execpath", "init_cwd"]);

/** Prefixes added by npm (`npm_config_prefix` breaks `nvm` in opened shells). */
const NPM_RUNNER_PREFIXES = ["npm_config_", "npm_lifecycle_", "npm_package_"] as const;

function isNpmRunnerKey(key: string): boolean {
  const lower = key.toLowerCase();
  return (
    NPM_RUNNER_KEYS.has(lower) || NPM_RUNNER_PREFIXES.some((prefix) => lower.startsWith(prefix))
  );
}

/**
 * The environment of a terminal Upriv opens: Upriv's own, with the host's
 * TMPDIR, without what names the AppImage, Electron, Upriv's own font list, or
 * an npm dev launcher, and with the search lists cleaned of everything inside `$APPDIR`. Windows
 * lists are `;` separated and stay as they are.
 */
export function terminalEnv(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  resources: string | undefined = process.resourcesPath,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  const tmpdir = hostTmpdir(env);
  if (tmpdir === undefined) delete out.TMPDIR;
  else out.TMPDIR = tmpdir;
  for (const key of APPIMAGE_KEYS) delete out[key];
  if (resources && out.FONTCONFIG_FILE === ownFontConfig(resources)) delete out.FONTCONFIG_FILE;
  for (const key of Object.keys(out)) {
    if (key.startsWith("ELECTRON_") || isNpmRunnerKey(key)) delete out[key];
  }
  if (platform !== "win32") cleanSearchLists(out, env.APPDIR);
  return out;
}
