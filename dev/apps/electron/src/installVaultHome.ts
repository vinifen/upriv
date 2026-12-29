import fs from "node:fs";
import path from "node:path";

/** How a packaged desktop build places the default data folder. */
export type PackagedVaultHome = "portable" | "installed";

/**
 * Portable artifacts keep `.upriv` beside the program.
 * Every other packaged build uses the OS user-data directory, including a
 * Windows installer whose install folder is writable
 * ({@link windowsInstalledAppHome} has the one exception).
 */
export function packagedVaultHome(input: {
  platform: NodeJS.Platform;
  portableExecutableDir?: string;
  appImageFile?: boolean;
  portableFile?: boolean;
}): PackagedVaultHome {
  const portableDir = input.portableExecutableDir?.trim() ?? "";
  if (input.platform === "win32" && portableDir.length > 0) return "portable";
  if (input.portableFile) return "portable";
  if (input.appImageFile) return "portable";
  return "installed";
}

/**
 * App home of a Linux user, `null` with no home folder to look in. An account
 * has no `~/.local/share` until a program makes it, owner-only as the XDG base
 * directory specification says, and core makes a data folder only inside a
 * folder that answers. Upriv's own folder there comes with the data folder.
 */
export function linuxUserDataHome(env: NodeJS.ProcessEnv): string | null {
  const xdg = env.XDG_DATA_HOME ?? "";
  if (!path.isAbsolute(xdg) && !env.HOME) return null;
  const share = path.isAbsolute(xdg) ? xdg : path.join(env.HOME as string, ".local", "share");
  try {
    fs.mkdirSync(share, { recursive: true, mode: 0o700 });
  } catch {
    // Setup says the folder is not there.
  }
  return path.join(share, "upriv");
}

/**
 * App home of an installed Windows build: the user-data folder, or the install
 * folder when only that one is in use as one (a portable copy installed over):
 * its data folder opens where it is.
 */
export function windowsInstalledAppHome(installDir: string, userData: string): string {
  return !holdsAppHome(userData) && holdsAppHome(installDir) ? installDir : userData;
}

/**
 * True when `dir` holds what an app home does: a data folder, in it or in its
 * Upriv folder as Default finds it, or the data folder list.
 */
function holdsAppHome(dir: string): boolean {
  return (
    isDirectory(path.join(dir, ".upriv")) ||
    isDirectory(path.join(dir, "Upriv", ".upriv")) ||
    fs.existsSync(path.join(dir, ".upriv-data-folders.toml"))
  );
}

/** A link to a folder counts, as it does for core. One that does not answer is none. */
function isDirectory(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}
