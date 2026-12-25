// A stamp proves that a built file still matches what it was built from: the
// SHA-256 of the built files and of each file they came from, one
// `<hash>  <path>` line each (sha256sum's format), paths relative to dev/.
// The script that builds writes it (`third-party-notices.mjs`,
// `android-ffi-stamp.mjs`); what packs the result checks it, so a package
// never carries notices written for other lockfiles, or a native library
// built from other sources: `apps/electron/scripts/afterPack.cjs` for the
// desktop packages, and the Gradle build of `apps/mobile/modules/upriv-core`
// for the APK.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Where each stamp is, relative to dev/.
 * @type {{ desktopNotices: string, androidNotices: string, androidFfi: string }}
 */
export const STAMPS = {
  desktopNotices: "target/notices/desktop.sha256",
  androidNotices: "target/notices/android.sha256",
  androidFfi: "target/android-ffi.sha256",
};

/** @param {string} file */
function sha256(file) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/**
 * Writes the stamp of `files`, each relative to `devRoot` and written with `/`.
 * @param {string} devRoot
 * @param {string} stamp One of {@link STAMPS}.
 * @param {string[]} files
 */
export function writeStamp(devRoot, stamp, files) {
  const lines = files.map((file) => `${sha256(path.join(devRoot, file))}  ${file}\n`);
  fs.writeFileSync(path.join(devRoot, stamp), lines.join(""));
}

/**
 * The files of a stamp that are gone or changed since it was written, or the
 * stamp itself when there is none.
 * @param {string} devRoot
 * @param {string} stamp One of {@link STAMPS}.
 * @returns {string[]}
 */
export function staleFiles(devRoot, stamp) {
  const at = path.join(devRoot, stamp);
  if (!fs.existsSync(at)) return [stamp];
  return fs
    .readFileSync(at, "utf8")
    .split("\n")
    .filter(Boolean)
    .filter((line) => {
      const file = path.join(devRoot, line.slice(66));
      const isFile = fs.statSync(file, { throwIfNoEntry: false })?.isFile() ?? false;
      return !isFile || sha256(file) !== line.slice(0, 64);
    })
    .map((line) => line.slice(66));
}
