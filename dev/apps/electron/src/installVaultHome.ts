import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** How a packaged desktop build places the default data folder. */
export type PackagedVaultHome = "portable" | "installed";

/**
 * Portable artifacts keep `.upriv` beside the program.
 * Every other packaged build uses the OS user-data directory, including a
 * Windows installer whose install folder is writable.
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

export type InstallVaultRelocateNotice = "left_behind" | "move_failed";

export type InstallVaultRelocate = {
  /** Folder Electron should pin as `UPRIV_DEFAULT_DATA_FOLDER_ANCHOR`. */
  anchor: string;
  notice: InstallVaultRelocateNotice | null;
  /** The folder that still holds the data folder: left behind, or where the move failed. */
  noticePath: string | null;
};

/** The folder Upriv makes to hold a data folder, as Default finds it in an app home. */
const UPRIV_FOLDER = "Upriv";
/** The data folder's marker folder. */
const DATA_FOLDER_MARKER = ".upriv";
/** The vaults' backups in the Data folder choice, beside `.upriv`. */
const BACKUPS_CONTAINER = "upriv-backups";
/** What the data folder holds and how to move it, beside `.upriv`. */
const README = "README.md";

// The migration runs before core starts. The test checks this digest against
// core's UPRIV-FOLDER-README.md, including every translation.
function isUprivReadme(file: string): boolean {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 64 * 1024) return false;
    const text = fs.readFileSync(file, "utf8").replaceAll("\r\n", "\n");
    return (
      createHash("sha256").update(text).digest("hex") ===
      "a4be074df18766d15dd0ef4649abbd6d11d60a3de60de9a1d232645c05af1247"
    );
  } catch {
    return false;
  }
}

/**
 * Move the data folder out of a Windows install directory to where Default
 * makes one in the user-data folder ({@link landingFolder}), and
 * `.upriv-data-folders.toml` into the user-data folder when it has none there.
 *
 * The install directory's data folder is found in Default's order: `.upriv` in
 * it, else in its Upriv folder. Its `upriv-backups/` goes first, then `.upriv`,
 * then its `README.md`, each removed only after the destination has the same
 * files; a failed `.upriv` move takes the backups back. When the user-data
 * folder already holds a data folder, both stay and `anchor` is the user-data
 * folder. When the move fails, `anchor` stays the install directory so this
 * launch can still open the vaults.
 */
export function relocateInstallDirVault(
  installDir: string,
  userData: string,
): InstallVaultRelocate {
  const install = path.resolve(installDir);
  const home = path.resolve(userData);
  if (install === home) {
    return { anchor: home, notice: null, noticePath: null };
  }
  const source = installDataFolder(install);
  if (source === null) {
    moveAlias(install, home);
    return { anchor: home, notice: null, noticePath: null };
  }
  const failed: InstallVaultRelocate = {
    anchor: install,
    notice: "move_failed",
    noticePath: source.folder,
  };
  if (source.linked) return failed;
  if (holdsDataFolder(home) || holdsDataFolder(path.join(home, UPRIV_FOLDER))) {
    moveAlias(install, home);
    return { anchor: home, notice: "left_behind", noticePath: source.folder };
  }
  const dest = landingFolder(home);
  const names = [BACKUPS_CONTAINER, DATA_FOLDER_MARKER].filter((name) =>
    exists(path.join(source.folder, name)),
  );
  if (names.some((name) => exists(path.join(dest, name)))) return failed;
  const made = !exists(dest);
  try {
    fs.mkdirSync(dest, { recursive: true });
  } catch {
    return failed;
  }
  const undo = (): InstallVaultRelocate => {
    if (made) removeIfEmpty(dest);
    return failed;
  };
  const backupsMoved =
    names.includes(BACKUPS_CONTAINER) &&
    moveTree(path.join(source.folder, BACKUPS_CONTAINER), path.join(dest, BACKUPS_CONTAINER));
  if (names.includes(BACKUPS_CONTAINER) && !backupsMoved) return undo();
  if (
    !moveTree(path.join(source.folder, DATA_FOLDER_MARKER), path.join(dest, DATA_FOLDER_MARKER))
  ) {
    if (backupsMoved) {
      moveTree(path.join(dest, BACKUPS_CONTAINER), path.join(source.folder, BACKUPS_CONTAINER));
    }
    return undo();
  }
  if (!exists(path.join(dest, README)) && isUprivReadme(path.join(source.folder, README))) {
    try {
      moveFile(path.join(source.folder, README), path.join(dest, README));
    } catch {
      // The data folder moved; a README left behind changes nothing it holds.
    }
  }
  if (source.folder !== install) removeIfEmpty(source.folder);
  moveAlias(install, home);
  return { anchor: home, notice: null, noticePath: null };
}

/**
 * The install directory's data folder, in Default's order: `.upriv` in it,
 * else in its Upriv folder. `linked` when a link stands where a folder is
 * looked for: it is never moved.
 */
function installDataFolder(install: string): { folder: string; linked: boolean } | null {
  const marker = pathKind(path.join(install, DATA_FOLDER_MARKER));
  if (marker === "directory") return { folder: install, linked: false };
  if (marker === "symlink") return { folder: install, linked: true };
  const upriv = path.join(install, UPRIV_FOLDER);
  const holder = pathKind(upriv);
  if (holder === "other") return null;
  const inner = pathKind(path.join(upriv, DATA_FOLDER_MARKER));
  if (inner === "other") return null;
  return { folder: upriv, linked: holder === "symlink" || inner === "symlink" };
}

/**
 * Where Default makes a data folder in `home`, as core's rule does: `home`
 * itself when it is named Upriv in any case (the user-data folder on
 * Windows), else its Upriv folder.
 */
function landingFolder(home: string): string {
  return path.basename(home).toLowerCase() === UPRIV_FOLDER.toLowerCase()
    ? home
    : path.join(home, UPRIV_FOLDER);
}

function holdsDataFolder(folder: string): boolean {
  return pathKind(path.join(folder, DATA_FOLDER_MARKER)) === "directory";
}

function exists(target: string): boolean {
  try {
    fs.lstatSync(target);
    return true;
  } catch {
    return false;
  }
}

/** Removes `dir` only when it is an empty folder; anything else stays. */
function removeIfEmpty(dir: string): void {
  try {
    fs.rmdirSync(dir);
  } catch {
    // Not empty, or not there: it stays as it is.
  }
}

function pathKind(target: string): "directory" | "symlink" | "other" {
  try {
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink()) return "symlink";
    if (stat.isDirectory()) return "directory";
    return "other";
  } catch {
    return "other";
  }
}

function moveAlias(installDir: string, userData: string): void {
  try {
    const source = path.join(installDir, ".upriv-data-folders.toml");
    const dest = path.join(userData, ".upriv-data-folders.toml");
    if (!existsFile(source) || existsFile(dest)) return;
    fs.mkdirSync(userData, { recursive: true });
    moveFile(source, dest);
  } catch {
    // The data folder move already finished. A leftover alias is retried next launch.
  }
}

function existsFile(file: string): boolean {
  try {
    return fs.lstatSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * `false` leaves `source` in place and does not keep a partial `dest`.
 * A symlink anywhere in the tree fails the move. After a verified copy, a
 * failure to delete `source` still counts as success: the destination is complete.
 */
function moveTree(source: string, dest: string): boolean {
  try {
    if (containsSymlink(source)) return false;
  } catch {
    return false;
  }
  try {
    fs.renameSync(source, dest);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EXDEV") return false;
  }
  try {
    fs.cpSync(source, dest, { recursive: true, verbatimSymlinks: true });
    if (!sameFiles(source, dest)) {
      fs.rmSync(dest, { recursive: true, force: true });
      return false;
    }
  } catch {
    fs.rmSync(dest, { recursive: true, force: true });
    return false;
  }
  try {
    fs.rmSync(source, { recursive: true, force: true });
  } catch {
    // Destination matches. The next launch reports the leftover source.
  }
  return true;
}

function moveFile(source: string, dest: string): void {
  try {
    fs.renameSync(source, dest);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EXDEV") return;
    fs.copyFileSync(source, dest);
    fs.rmSync(source, { force: true });
  }
}

function containsSymlink(dir: string): boolean {
  for (const name of fs.readdirSync(dir)) {
    const child = path.join(dir, name);
    const stat = fs.lstatSync(child);
    if (stat.isSymbolicLink()) return true;
    if (stat.isDirectory() && containsSymlink(child)) return true;
  }
  return false;
}

function sameFiles(source: string, dest: string): boolean {
  const left = fileList(source);
  const right = fileList(dest);
  if (left == null || right == null) return false;
  return left.join("\n") === right.join("\n");
}

function fileList(dir: string, prefix = ""): string[] | null {
  const lines: string[] = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const child = path.join(dir, name);
    const rel = prefix.length === 0 ? name : `${prefix}/${name}`;
    const stat = fs.lstatSync(child);
    if (stat.isSymbolicLink()) return null;
    if (stat.isDirectory()) {
      lines.push(`${rel}/`);
      const nested = fileList(child, rel);
      if (nested == null) return null;
      lines.push(...nested);
    } else if (stat.isFile()) {
      lines.push(`${rel}:${stat.size}`);
    }
  }
  return lines;
}
