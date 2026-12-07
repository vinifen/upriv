// The stamp of a mode's third-party notices: the SHA-256 of the notices file
// and of each file that pins what it lists, one `<hash>  <path>` line each
// (sha256sum's format), paths relative to dev/. `../third-party-notices.mjs`
// writes it beside the notices; what packs them checks it, so a package never
// carries notices written for other lockfiles, package lists, or version:
// `apps/electron/scripts/afterPack.cjs` for the desktop packages, and the
// Gradle build of `apps/mobile/modules/upriv-core` for the APK.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** @typedef {"desktop" | "android"} Mode */

/**
 * The stamp's path, relative to dev/.
 * @param {Mode} mode
 */
export function stampPath(mode) {
  return `target/notices/${mode}.sha256`;
}

/** @param {string} file */
function sha256(file) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/**
 * Writes the stamp of `files`, each relative to `devRoot` and written with `/`.
 * @param {string} devRoot
 * @param {Mode} mode
 * @param {string[]} files
 */
export function writeStamp(devRoot, mode, files) {
  const lines = files.map((file) => `${sha256(path.join(devRoot, file))}  ${file}\n`);
  fs.writeFileSync(path.join(devRoot, stampPath(mode)), lines.join(""));
}

/**
 * The files of a mode's stamp that are gone or changed since it was written,
 * or the stamp itself when there is none.
 * @param {string} devRoot
 * @param {Mode} mode
 * @returns {string[]}
 */
export function staleFiles(devRoot, mode) {
  const stamp = path.join(devRoot, stampPath(mode));
  if (!fs.existsSync(stamp)) return [stampPath(mode)];
  return fs
    .readFileSync(stamp, "utf8")
    .split("\n")
    .filter(Boolean)
    .filter((line) => {
      const file = path.join(devRoot, line.slice(66));
      const isFile = fs.statSync(file, { throwIfNoEntry: false })?.isFile() ?? false;
      return !isFile || sha256(file) !== line.slice(0, 64);
    })
    .map((line) => line.slice(66));
}
