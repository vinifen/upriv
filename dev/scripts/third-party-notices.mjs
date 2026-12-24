#!/usr/bin/env node
/**
 * Writes the third-party notices of one artifact: each component by other
 * authors that it carries, with its version, its license, where its source
 * code is, and the license texts and notices that go with it. `notices/`
 * holds what no manifest says (`components.mjs`) and the standard license
 * texts.
 *
 *   node scripts/third-party-notices.mjs desktop
 *     From dev/, after the window's build (`npm run build:electron --prefix
 *     apps/desktop`), which lists the packages of its bundle. Writes
 *     target/notices/desktop/THIRD-PARTY-NOTICES.txt, which the desktop
 *     packages carry beside the program. `npm run build:notices` in
 *     apps/electron runs it, and so does each of its packaging scripts.
 *
 *   node scripts/third-party-notices.mjs android
 *     From dev/, after the PDF viewer's build (`npm run build:pdf-viewer
 *     --prefix apps/mobile`) and Expo's prebuild of apps/mobile/android.
 *     Bundles the app's JavaScript to list its packages, and asks Gradle for
 *     the Android libraries. Writes the asset third-party-notices.txt of
 *     modules/upriv-core, which the APK carries. `npm run build:notices` in
 *     apps/mobile runs it, and so does `npm run android`.
 *
 * Each mode also writes the stamp of its notices (`stamp.mjs`), which
 * the packaging checks before it carries them.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

import { packageFolder } from "../apps/shared/vite/bundledPackages.mjs";
import {
  ANDROID_NATIVE_COMPONENTS,
  ANDROID_NATIVE_LIBRARIES,
  APPIMAGE,
  DESKTOP_FONTS,
  DESKTOP_STYLE_PACKAGES,
  MAVEN_OVERRIDES,
  OWN_GRADLE_PROJECTS,
  PDFJS_ASSETS,
  POM_LICENSE_NAMES,
  WINFSP,
} from "./notices/components.mjs";
import { STAMPS, writeStamp } from "./stamp.mjs";

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const devRoot = path.resolve(scriptsDir, "..");
const noticesDir = path.join(scriptsDir, "notices");
const builtDir = path.join(devRoot, "target/notices");
const mobileRoot = path.join(devRoot, "apps/mobile");
const version = fs.readFileSync(path.join(devRoot, "../VERSION"), "utf8").trim();

/** The targets `build-android-ffi.sh` builds libupriv_ffi.so for. */
const ANDROID_TARGETS = [
  "aarch64-linux-android",
  "armv7-linux-androideabi",
  "x86_64-linux-android",
];

/**
 * The files that pin what each mode's notices list, relative to dev/, which
 * their stamp covers: the version, the Rust toolchain and lockfile, the
 * package lists the builds write, and the files that pin the other packages
 * and libraries (the npm lockfiles, the Gradle file of Upriv's module, and
 * the components no manifest names).
 */
const PINS = {
  desktop: [
    "../VERSION",
    "rust-toolchain.toml",
    "Cargo.lock",
    "scripts/notices/components.mjs",
    "target/notices/renderer-packages.json",
    "apps/desktop/package-lock.json",
    "apps/electron/package-lock.json",
  ],
  android: [
    "../VERSION",
    "rust-toolchain.toml",
    "Cargo.lock",
    "scripts/notices/components.mjs",
    "target/notices/pdf-viewer-packages.json",
    "apps/mobile/package-lock.json",
    "apps/mobile/modules/upriv-core/android/build.gradle",
  ],
};

const INTRO =
  "Upriv includes the software below, by other authors. Each entry names its version, its " +
  "license, and where its source code is, then the numbers of its license texts and notices, " +
  "which follow at the end.";

/**
 * A file of a package or an archive that holds its license or a notice:
 * LICENSE, LICENSE-MIT, LICENCE.md, LICENSE-Apache-2.0_WITH_LLVM-exception,
 * COPYING, NOTICES.md, … (a dot inside the name only before a digit, so no
 * class file such as `License.class` is one).
 */
const LICENSE_FILE =
  /^(licen[cs]e|copying|copyright|notices?|unlicense)([-_](?:[\w-]|\.\d)*)?(\.txt|\.md)?$/i;

/**
 * Vite's license file also holds the licenses of what its own tools bundle;
 * only the part above them covers the helpers Vite puts in a bundle.
 */
const VITE_BUNDLED_LICENSES = /^# Licenses of bundled dependencies/m;

/**
 * @typedef {{
 *   name: string,
 *   version?: string,
 *   license: string,
 *   source: string,
 *   notice?: string[],
 *   note?: string,
 *   texts: string[],
 * }} Entry
 * One component of a section; `texts` are the texts themselves.
 * @typedef {{ title: string, intro: string, entries: Entry[] }} Section
 * @typedef {{ name: string, version: string, dir: string }} NpmPackage
 */

/**
 * @param {string} message
 * @returns {never}
 */
function fail(message) {
  console.error(`third-party-notices: ${message}`);
  process.exit(1);
}

/**
 * Runs a command and returns what it prints; what it reports goes to stderr.
 * @param {string} command
 * @param {string[]} args
 * @param {import("node:child_process").ExecFileSyncOptions} [options]
 * @returns {string}
 */
function run(command, args, options = {}) {
  try {
    return String(
      execFileSync(command, args, {
        encoding: "utf8",
        maxBuffer: 512 * 1024 * 1024,
        stdio: ["ignore", "pipe", "inherit"],
        ...options,
      }),
    );
  } catch {
    return fail(`\`${command} ${args.join(" ")}\` failed`);
  }
}

/**
 * Writes a mode's notices, then their stamp.
 * @param {keyof typeof PINS} mode
 * @param {string} file
 * @param {string} text
 */
function writeNotices(mode, file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  const notices = path.relative(devRoot, file).split(path.sep).join("/");
  const stamp = mode === "desktop" ? STAMPS.desktopNotices : STAMPS.androidNotices;
  writeStamp(devRoot, stamp, [notices, ...PINS[mode]]);
  console.log(`Wrote ${notices}`);
}

// ---------------------------------------------------------------------------
// Texts

/**
 * The license files of a package's folder.
 * @param {string} dir
 */
function folderTexts(dir) {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((item) => item.isFile() && LICENSE_FILE.test(item.name))
    .map((item) => item.name)
    .sort()
    .map((name) => fs.readFileSync(path.join(dir, name), "utf8"));
}

/**
 * The standard text of a license, by its SPDX id (`-only` and `-or-later`
 * share one), or `null` when `notices/licenses/` has none.
 * @param {string} id
 */
function standardText(id) {
  const file = path.join(noticesDir, "licenses", `${id.replace(/-(only|or-later)$/, "")}.txt`);
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
}

/**
 * The license ids of an SPDX expression; `MIT/Apache-2.0`, an older form,
 * reads as `MIT OR Apache-2.0`.
 * @param {string} expression
 */
function licenseIds(expression) {
  return expression
    .split(/\s+(?:OR|AND|WITH)\s+|[()/]/)
    .map((id) => id.trim())
    .filter(Boolean);
}

/**
 * The standard texts of every license of an expression.
 * @param {string} expression
 * @param {string} owner
 */
function standardTexts(expression, owner) {
  return licenseIds(expression).map(
    (id) =>
      standardText(id) ??
      fail(`${owner}: no text for ${id}; add scripts/notices/licenses/${id}.txt`),
  );
}

/**
 * A text a component names: a standard text by its SPDX id, or a file by its
 * path from dev/ (a path holds a `/`).
 * @param {string} ref
 */
function namedText(ref) {
  if (ref.includes("/")) return fs.readFileSync(path.join(devRoot, ref), "utf8");
  return standardText(ref) ?? fail(`no text for ${ref}; add scripts/notices/licenses/${ref}.txt`);
}

/**
 * A component of `components.mjs` as an entry.
 * @param {import("./notices/components.mjs").Component} component
 * @returns {Entry}
 */
function componentEntry({ texts, ...component }) {
  return { ...component, texts: texts.map(namedText) };
}

/**
 * Wraps a paragraph at 80 columns.
 * @param {string} text
 */
function wrap(text) {
  const lines = [];
  let line = "";
  for (const word of text.split(/\s+/)) {
    if (line && line.length + 1 + word.length > 80) {
      lines.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  return [...lines, line];
}

/**
 * The notices file: the sections and their entries, each with the numbers of
 * its texts, then every distinct text once (texts that differ only in spacing
 * are one).
 * @param {string} title
 * @param {Section[]} sections
 */
function render(title, sections) {
  /** @type {Map<string, number>} */
  const numbers = new Map();
  /** @type {string[]} */
  const texts = [];
  const lines = [title, "", ...wrap(INTRO)];
  for (const section of sections) {
    lines.push("", "", `== ${section.title} ==`, "", ...wrap(section.intro));
    const entries = [...section.entries].sort(
      (a, b) =>
        a.name.localeCompare(b.name, "en", { sensitivity: "base" }) ||
        (a.version ?? "").localeCompare(b.version ?? "", "en", { numeric: true }),
    );
    for (const entry of entries) {
      if (!entry.texts.length) fail(`${entry.name} has no license text`);
      lines.push("", entry.version ? `${entry.name} ${entry.version}` : entry.name);
      lines.push(`  License: ${entry.license}`, `  Source: ${entry.source}`);
      (entry.notice ?? []).forEach((line, i) =>
        lines.push(`${i ? "          " : "  Notice: "}${line}`),
      );
      if (entry.note) lines.push(`  Note: ${entry.note}`);
      const refs = new Set();
      for (const text of entry.texts) {
        const clean = text
          .replace(/^﻿/, "")
          .replace(/\r\n?/g, "\n")
          .replace(/[ \t\f]+$/gm, "")
          .trim();
        const key = clean.replace(/\s+/g, " ");
        if (!numbers.has(key)) numbers.set(key, texts.push(clean));
        refs.add(numbers.get(key));
      }
      lines.push(`  Texts: ${[...refs].map((number) => `[${number}]`).join(" ")}`);
    }
  }
  lines.push("", "", "== Texts ==");
  texts.forEach((text, i) => lines.push("", `---- [${i + 1}] ----`, "", text));
  return `${lines.join("\n")}\n`;
}

// ---------------------------------------------------------------------------
// Rust

/** rustc's host triple and version. */
function rustc() {
  const info = run("rustc", ["-vV"], { cwd: devRoot });
  /** @param {string} name */
  const field = (name) =>
    info.match(new RegExp(`^${name}: (.+)$`, "m"))?.[1] ?? fail(`rustc -vV names no ${name}`);
  return { host: field("host"), release: field("release") };
}

/**
 * The Rust standard library, built into every Rust program.
 * @param {string} release
 * @returns {Entry}
 */
function rustStd(release) {
  const license = "MIT OR Apache-2.0";
  return {
    name: "Rust standard library",
    version: release,
    license,
    source: "https://github.com/rust-lang/rust",
    texts: standardTexts(license, "the Rust standard library"),
  };
}

/**
 * The crates built into the workspace crates `roots` for each target: every
 * normal dependency, at the version the lockfile pins (Cargo downloads what
 * its cache lacks). A proc-macro runs inside the compiler, so neither it nor
 * what only it uses reaches the program.
 * @param {string[]} roots
 * @param {string[]} targets
 * @returns {Entry[]}
 */
function rustCrates(roots, targets) {
  const crates = new Map();
  for (const target of targets) {
    const args = ["metadata", "--format-version", "1", "--locked"];
    const meta = JSON.parse(run("cargo", [...args, "--filter-platform", target], { cwd: devRoot }));
    const members = new Set(meta.workspace_members);
    const packages = new Map(meta.packages.map((/** @type {any} */ pkg) => [pkg.id, pkg]));
    const deps = new Map(meta.resolve.nodes.map((/** @type {any} */ node) => [node.id, node.deps]));
    const stack = meta.packages
      .filter((/** @type {any} */ pkg) => members.has(pkg.id) && roots.includes(pkg.name))
      .map((/** @type {any} */ pkg) => pkg.id);
    if (stack.length !== roots.length) fail(`cargo metadata does not list ${roots.join(" and ")}`);
    const seen = new Set();
    while (stack.length) {
      const id = stack.pop();
      if (seen.has(id)) continue;
      seen.add(id);
      const pkg = packages.get(id);
      if (pkg.targets.some((/** @type {any} */ t) => t.kind.includes("proc-macro"))) continue;
      if (!members.has(id)) crates.set(id, pkg);
      for (const dep of deps.get(id)) {
        if (dep.dep_kinds.some((/** @type {any} */ kind) => kind.kind === null))
          stack.push(dep.pkg);
      }
    }
  }
  return [...crates.values()].map(crateEntry);
}

/**
 * A crate from crates.io, or its copy in dev/vendor/, which is the same
 * published version.
 * @param {any} pkg
 * @returns {Entry}
 */
function crateEntry(pkg) {
  const owner = `crate ${pkg.name} ${pkg.version}`;
  if (pkg.source !== null && !pkg.source.startsWith("registry+")) {
    fail(`${owner} comes from ${pkg.source}`);
  }
  const license = pkg.license ?? fail(`${owner} names no license`);
  const texts = folderTexts(path.dirname(pkg.manifest_path));
  return {
    name: pkg.name,
    version: pkg.version,
    license,
    source: `https://crates.io/crates/${pkg.name}/${pkg.version}`,
    texts: texts.length ? texts : standardTexts(license, owner),
  };
}

// ---------------------------------------------------------------------------
// npm

/**
 * @param {string} dir
 * @returns {NpmPackage}
 */
function packageAt(dir) {
  const { name, version } = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
  return { name, version, dir };
}

/**
 * The packages a Vite build lists (`apps/shared/vite/bundledPackages.mjs`).
 * @param {string} file
 * @param {string} build
 * @returns {NpmPackage[]}
 */
function builtPackages(file, build) {
  const list = path.join(builtDir, file);
  if (!fs.existsSync(list))
    fail(`${path.relative(devRoot, list)} is missing: run \`${build}\` first`);
  return JSON.parse(fs.readFileSync(list, "utf8"));
}

/**
 * @param {NpmPackage} pkg
 * @param {string} [note]
 * @returns {Entry}
 */
function npmEntry({ name, version, dir }, note) {
  const owner = `npm package ${name} ${version}`;
  const { license } = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
  if (typeof license !== "string") fail(`${owner} names no license`);
  let texts = folderTexts(dir);
  if (name === "vite") texts = texts.map((text) => text.split(VITE_BUNDLED_LICENSES)[0]);
  return {
    name,
    version,
    license,
    source: `https://www.npmjs.com/package/${name}/v/${version}`,
    note,
    texts: texts.length ? texts : standardTexts(license, owner),
  };
}

/**
 * pdf.js's CMaps and standard fonts, which a build copies from the pdfjs-dist
 * of its bundle (`apps/shared/vite/pdfjsAssets.mjs`).
 * @param {NpmPackage[]} packages
 * @returns {Entry[]}
 */
function pdfjsEntries(packages) {
  const pdfjs =
    packages.find((pkg) => pkg.name === "pdfjs-dist") ?? fail("the bundle holds no pdfjs-dist");
  return PDFJS_ASSETS.map(({ files, texts, ...asset }) => ({
    ...asset,
    note: `Copied from pdfjs-dist ${pdfjs.version}.`,
    texts: [
      ...files.map((file) => fs.readFileSync(path.join(pdfjs.dir, file), "utf8")),
      ...texts.map(namedText),
    ],
  }));
}

// ---------------------------------------------------------------------------
// Desktop

/** @returns {Entry} */
function electronEntry() {
  const require = createRequire(path.join(devRoot, "apps/electron/package.json"));
  const electron = npmEntry(packageAt(path.dirname(require.resolve("electron/package.json"))));
  return {
    ...electron,
    name: "Electron",
    source: `https://github.com/electron/electron/tree/v${electron.version}`,
    note: "Chromium, Node.js, and the other software inside Electron are listed in LICENSES.chromium.html, beside the program.",
  };
}

/** @returns {Section} */
function appImageSection() {
  const electron = JSON.parse(
    fs.readFileSync(path.join(devRoot, "apps/electron/package.json"), "utf8"),
  );
  const toolset = electron.build?.toolsets?.appimage;
  if (toolset !== APPIMAGE.toolset) {
    fail(
      `apps/electron builds the AppImage with toolset ${toolset}, and the notices list the ` +
        `libraries of toolset ${APPIMAGE.toolset}: update APPIMAGE in scripts/notices/components.mjs`,
    );
  }
  return {
    title: "AppImage libraries",
    intro: `The AppImage carries these libraries in usr/lib, from electron-builder's AppImage tools (${APPIMAGE.release}). The .deb carries none of them.`,
    entries: Object.entries(APPIMAGE.libraries).map(([file, library]) => ({
      ...componentEntry(library),
      note: [`In usr/lib/${file}.`, library.note].filter(Boolean).join(" "),
    })),
  };
}

function desktop() {
  /** @type {Record<string, string>} */
  const systems = { linux: "Linux", win32: "Windows", darwin: "macOS" };
  const system =
    systems[process.platform] ?? fail(`Upriv has no desktop package for ${process.platform}`);
  const { host, release } = rustc();
  const window = builtPackages(
    "renderer-packages.json",
    "npm run build:electron --prefix apps/desktop",
  );
  const desktopRequire = createRequire(path.join(devRoot, "apps/desktop/package.json"));
  // The FUSE helper (libupriv_fuse.so) ships only in the Linux packages.
  const fuse = process.platform === "linux";
  /** @type {Section[]} */
  const sections = [
    {
      title: "Rust crates",
      intro: `Built into Upriv's background program${fuse ? " and its FUSE helper" : ""}.`,
      entries: [
        rustStd(release),
        ...rustCrates(fuse ? ["upriv-daemon", "upriv-fuse"] : ["upriv-daemon"], [host]),
      ],
    },
    {
      title: "npm packages",
      intro: "Built into Upriv's window.",
      entries: [
        ...window.map((pkg) => npmEntry(pkg)),
        ...DESKTOP_STYLE_PACKAGES.map(({ name, note }) =>
          npmEntry(packageAt(path.dirname(desktopRequire.resolve(`${name}/package.json`))), note),
        ),
      ],
    },
    {
      title: "Fonts and pdf.js files",
      intro: "Files Upriv's window loads.",
      entries: [componentEntry(DESKTOP_FONTS), ...pdfjsEntries(window)],
    },
    { title: "Electron", intro: "The program Upriv's window runs in.", entries: [electronEntry()] },
  ];
  if (process.platform === "win32") {
    sections.push({
      title: "WinFsp",
      intro:
        "The Windows packages carry the WinFsp installer, which Upriv offers to run when an unlocked folder needs WinFsp.",
      entries: [componentEntry(WINFSP)],
    });
  }
  if (process.platform === "linux") sections.push(appImageSection());
  writeNotices(
    "desktop",
    path.join(builtDir, "desktop/THIRD-PARTY-NOTICES.txt"),
    render(`Upriv ${version} for ${system}: third-party notices`, sections),
  );
}

// ---------------------------------------------------------------------------
// Android

/**
 * The packages of the app's JavaScript bundle: Metro bundles it as a release
 * build does, and its source map names every module from the app's folder.
 * @returns {NpmPackage[]}
 */
function bundlePackages() {
  const out = path.join(builtDir, "metro");
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  const map = path.join(out, "index.android.bundle.map");
  const { main } = JSON.parse(fs.readFileSync(path.join(mobileRoot, "package.json"), "utf8"));
  const expo = createRequire(path.join(mobileRoot, "package.json")).resolve("expo/bin/cli");
  const args = ["export:embed", "--platform", "android", "--dev", "false", "--entry-file", main];
  const outputs = [
    "--bundle-output",
    path.join(out, "index.android.bundle"),
    "--sourcemap-output",
    map,
  ];
  run(process.execPath, [expo, ...args, ...outputs, "--assets-dest", path.join(out, "assets")], {
    cwd: mobileRoot,
    stdio: ["ignore", "ignore", "inherit"],
  });
  const folders = new Set();
  for (const source of JSON.parse(fs.readFileSync(map, "utf8")).sources) {
    // Metro's own modules (its prelude, Expo's polyfills) have names that are not paths.
    if (!source.startsWith("/")) continue;
    const folder = packageFolder(path.join(mobileRoot, source));
    if (folder) folders.add(folder);
  }
  return [...folders].map(packageAt);
}

/** Where Android Studio installs the SDK, which Expo's CLI also assumes when ANDROID_HOME is unset. */
function androidSdk() {
  /** @type {Record<string, string>} */
  const homes = {
    linux: path.join(os.homedir(), "Android/Sdk"),
    darwin: path.join(os.homedir(), "Library/Android/sdk"),
    win32: path.join(process.env.LOCALAPPDATA ?? os.homedir(), "Android/Sdk"),
  };
  const sdk = homes[process.platform];
  return sdk && fs.existsSync(sdk) ? sdk : undefined;
}

/**
 * The npm package a Gradle project's folder sits in.
 * @param {string} dir
 * @returns {NpmPackage}
 */
function packageAbove(dir) {
  for (let at = dir; ; at = path.dirname(at)) {
    if (fs.existsSync(path.join(at, "package.json"))) return packageAt(at);
    if (path.dirname(at) === at) fail(`no npm package holds ${dir}`);
  }
}

/**
 * The app's release runtime classpath, from Gradle
 * (`notices/runtime-classpath.gradle`): the npm packages of its project
 * modules other than Upriv's own, and each external module's archives.
 * @param {string} androidDir
 */
function runtimeClasspath(androidDir) {
  const env = { ...process.env };
  if (
    !env.ANDROID_HOME &&
    !env.ANDROID_SDK_ROOT &&
    !fs.existsSync(path.join(androidDir, "local.properties"))
  ) {
    env.ANDROID_HOME = androidSdk();
  }
  const windows = process.platform === "win32";
  const initScript = path.join(noticesDir, "runtime-classpath.gradle");
  const args = [
    "-q",
    "--no-configuration-cache",
    "--init-script",
    initScript,
    ":app:uprivRuntimeClasspath",
  ];
  // gradlew.bat runs through cmd.exe, which takes each argument quoted.
  const output = run(
    windows ? "gradlew.bat" : "./gradlew",
    windows ? args.map((arg) => `"${arg}"`) : args,
    { cwd: androidDir, env, shell: windows },
  );
  /** @type {NpmPackage[]} */
  const projects = [];
  /** @type {Map<string, Set<string>>} */
  const modules = new Map();
  for (const line of output.split(/\r?\n/)) {
    const [kind, id, ...rest] = line.split(" ");
    const file = rest.join(" ");
    if (kind === "project" && !OWN_GRADLE_PROJECTS.includes(id)) projects.push(packageAbove(file));
    if (kind === "module") modules.set(id, (modules.get(id) ?? new Set()).add(file));
  }
  if (!modules.size) fail("Gradle listed no Android library");
  return { projects, modules };
}

/**
 * The entries of a zip archive (an AAR or a JAR), each with a function that
 * reads its bytes.
 * @param {Buffer} zip
 * @param {string} label
 * @returns {{ name: string, read: () => Buffer }[]}
 */
function zipEntries(zip, label) {
  const end = zip.lastIndexOf(Buffer.from("PK\x05\x06", "latin1"));
  if (end < 0) fail(`${label} is not a zip archive`);
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  if (count === 0xffff || at === 0xffffffff) fail(`${label} is a zip64 archive`);
  const entries = [];
  for (let i = 0; i < count; i += 1) {
    if (zip.readUInt32LE(at) !== 0x02014b50) fail(`${label} has a damaged zip directory`);
    const method = zip.readUInt16LE(at + 10);
    const size = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28);
    const local = zip.readUInt32LE(at + 42);
    const name = zip.toString("utf8", at + 46, at + 46 + nameLength);
    entries.push({
      name,
      read() {
        const data = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
        const bytes = zip.subarray(data, data + size);
        if (method === 0) return bytes;
        if (method === 8) return zlib.inflateRawSync(bytes);
        return fail(`${label}: ${name} uses zip method ${method}`);
      },
    });
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  return entries;
}

/**
 * The entries of an Android library's archive, with those of an AAR's classes.jar.
 * @param {string} file
 */
function archiveEntries(file) {
  const label = path.basename(file);
  const entries = zipEntries(fs.readFileSync(file), label);
  const classes = entries.find((entry) => entry.name === "classes.jar");
  return classes ? [...entries, ...zipEntries(classes.read(), `${label}!classes.jar`)] : entries;
}

/**
 * The direct children of an XML fragment, by tag, each with the text inside it.
 * @param {string} xml
 */
function xmlChildren(xml) {
  const body = xml.replace(/<!--[\s\S]*?-->|<\?[\s\S]*?\?>/g, "");
  /** @type {Map<string, string[]>} */
  const children = new Map();
  let depth = 0;
  let start = 0;
  for (const match of body.matchAll(/<(\/?)([\w.:-]+)[^>]*?(\/?)>/g)) {
    const [whole, closing, tag, empty] = match;
    if (empty) continue;
    if (!closing) {
      if (depth === 0) start = match.index + whole.length;
      depth += 1;
    } else {
      depth -= 1;
      if (depth === 0)
        children.set(tag, [...(children.get(tag) ?? []), body.slice(start, match.index)]);
    }
  }
  return children;
}

/**
 * The text of a child element, with XML's escapes undone.
 * @param {Map<string, string[]>} children
 * @param {string} tag
 */
function xmlText(children, tag) {
  return children
    .get(tag)?.[0]
    ?.trim()
    .replace(
      /&(lt|gt|quot|apos|amp);/g,
      (_, name) => ({ lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" })[name],
    );
}

/**
 * A module's licenses and the URL of its source, from its POM in Gradle's
 * cache (`files-2.1/<group>/<name>/<version>/<hash>/`, beside the folder of
 * its archive) and the POMs of its parents for what it leaves out.
 * @param {string} id
 * @param {string} archive
 */
function pomInfo(id, archive) {
  const cache = path.resolve(path.dirname(archive), "../../../..");
  /** @type {string[]} */
  let licenses = [];
  /** @type {string | undefined} */
  let source;
  for (let coords = id.split(":"); coords.length && (!licenses.length || !source);) {
    const [group, name, version] = coords;
    const dir = path.join(cache, group, name, version);
    const pom = (fs.existsSync(dir) ? fs.readdirSync(dir) : [])
      .map((hash) => path.join(dir, hash, `${name}-${version}.pom`))
      .find((file) => fs.existsSync(file));
    if (!pom) fail(`Gradle's cache holds no POM of ${coords.join(":")}`);
    const project = xmlChildren(
      xmlChildren(fs.readFileSync(pom, "utf8")).get("project")?.[0] ?? "",
    );
    if (!licenses.length) {
      licenses = (xmlChildren(project.get("licenses")?.[0] ?? "").get("license") ?? []).map(
        (license) => xmlText(xmlChildren(license), "name") ?? "",
      );
    }
    source ??= [
      xmlText(xmlChildren(project.get("scm")?.[0] ?? ""), "url"),
      xmlText(project, "url"),
    ].find((url) => url && !url.includes("${"));
    const parent = xmlChildren(project.get("parent")?.[0] ?? "");
    coords = parent.size
      ? ["groupId", "artifactId", "version"].map((tag) => xmlText(parent, tag) ?? "")
      : [];
  }
  return { licenses, source };
}

/**
 * The React Native versions of the native components it builds
 * (`gradle/libs.versions.toml`), with `1_83_0` read as `1.83.0`.
 */
function reactNativeVersions() {
  const require = createRequire(path.join(mobileRoot, "package.json"));
  const rn = path.dirname(require.resolve("react-native/package.json"));
  const toml = fs.readFileSync(path.join(rn, "gradle/libs.versions.toml"), "utf8");
  const versions =
    toml.split(/^\[versions\]$/m)[1]?.split(/^\[/m)[0] ??
    fail("react-native's libs.versions.toml has no [versions]");
  return new Map(
    [...versions.matchAll(/^([\w-]+)\s*=\s*"([^"]+)"/gm)].map(([, key, value]) => [
      key,
      value.replaceAll("_", "."),
    ]),
  );
}

/**
 * The Android libraries, each with its license (`MAVEN_OVERRIDES` fills what
 * its POM leaves out), the license files its archive carries, and the
 * standard texts of its license; then the components of the native libraries
 * the archives carry (`ANDROID_NATIVE_LIBRARIES`).
 * @param {Map<string, Set<string>>} modules
 */
function androidLibraries(modules) {
  /** @type {Entry[]} */
  const libraries = [];
  /** @type {Map<string, Set<string>>} each component, and the native libraries that hold it */
  const holders = new Map();
  for (const [id, files] of modules) {
    const [group, name, moduleVersion] = id.split(":");
    const owner = `Android library ${id}`;
    const override = MAVEN_OVERRIDES[`${group}:${name}`] ?? MAVEN_OVERRIDES[group] ?? {};
    const pom = pomInfo(id, [...files][0]);
    let license = override.license;
    if (!license) {
      if (pom.licenses.length !== 1) {
        fail(
          `${owner}: its POM names ${pom.licenses.join(", ") || "no license"}; name its license in MAVEN_OVERRIDES`,
        );
      }
      license =
        POM_LICENSE_NAMES[
          /** @type {keyof typeof POM_LICENSE_NAMES} */ (pom.licenses[0].toLowerCase())
        ] ??
        fail(
          `${owner}: its POM names the license "${pom.licenses[0]}"; add it to POM_LICENSE_NAMES`,
        );
    }
    const archiveTexts = [];
    for (const file of files) {
      for (const entry of archiveEntries(file)) {
        if (!entry.name.endsWith("/") && LICENSE_FILE.test(path.posix.basename(entry.name))) {
          archiveTexts.push(entry.read().toString("utf8"));
        }
        const native = entry.name.match(/^jni\/[^/]+\/([^/]+\.so)$/)?.[1];
        if (!native) continue;
        const parts =
          ANDROID_NATIVE_LIBRARIES[native] ??
          fail(`${owner} carries ${native}, which ANDROID_NATIVE_LIBRARIES does not list`);
        for (const part of parts) holders.set(part, (holders.get(part) ?? new Set()).add(native));
      }
    }
    if (/\bMIT\b|\bBSD-/.test(license) && !override.notice && !archiveTexts.length) {
      fail(
        `${owner} is under ${license} and carries no notice: add its copyright to MAVEN_OVERRIDES`,
      );
    }
    libraries.push({
      name: `${group}:${name}`,
      version: moduleVersion,
      license,
      source:
        override.source ??
        pom.source ??
        fail(`${owner}: its POM names no source; add it to MAVEN_OVERRIDES`),
      notice: override.notice,
      note: override.note,
      texts: [...archiveTexts, ...(override.texts ?? licenseIds(license)).map(namedText)],
    });
  }
  const versions = reactNativeVersions();
  /** @type {Entry[]} */
  const natives = [...holders].map(([key, holding]) => {
    const { versionKey, ...component } =
      ANDROID_NATIVE_COMPONENTS[key] ?? fail(`ANDROID_NATIVE_COMPONENTS has no ${key}`);
    return {
      ...componentEntry(component),
      version: versionKey
        ? (versions.get(versionKey) ?? fail(`react-native names no ${versionKey} version`))
        : undefined,
      note: [`In ${[...holding].sort().join(", ")}.`, component.note].filter(Boolean).join(" "),
    };
  });
  return { libraries, natives };
}

function android() {
  const androidDir = path.join(mobileRoot, "android");
  if (!fs.existsSync(androidDir)) {
    fail(
      "apps/mobile/android is missing: run `npx expo prebuild --platform android` in apps/mobile first",
    );
  }
  const { release } = rustc();
  const viewer = builtPackages(
    "pdf-viewer-packages.json",
    "npm run build:pdf-viewer --prefix apps/mobile",
  );
  const { projects, modules } = runtimeClasspath(androidDir);
  /** @type {Map<string, NpmPackage>} */
  const packages = new Map();
  for (const pkg of [...bundlePackages(), ...viewer, ...projects])
    packages.set(`${pkg.name}@${pkg.version}`, pkg);
  const { libraries, natives } = androidLibraries(modules);
  /** @type {Section[]} */
  const sections = [
    {
      title: "Rust crates",
      intro: "Built into Upriv's native library, libupriv_ffi.so.",
      entries: [rustStd(release), ...rustCrates(["upriv-ffi"], ANDROID_TARGETS)],
    },
    {
      title: "npm packages",
      intro: "Built into Upriv's JavaScript bundle, its PDF viewer page, or its Android code.",
      entries: [...packages.values()].map((pkg) => npmEntry(pkg)),
    },
    {
      title: "Android libraries",
      intro: "Libraries the APK carries, from Maven repositories.",
      entries: libraries,
    },
    {
      title: "Native code in the Android libraries",
      intro:
        "Code by other authors inside the native libraries (.so) of the Android libraries above.",
      entries: natives,
    },
    {
      title: "pdf.js files",
      intro: "Files Upriv's PDF viewer page loads.",
      entries: pdfjsEntries(viewer),
    },
  ];
  writeNotices(
    "android",
    path.join(mobileRoot, "modules/upriv-core/android/src/main/assets/third-party-notices.txt"),
    render(`Upriv ${version} for Android: third-party notices`, sections),
  );
}

const mode = process.argv[2];
if (mode === "desktop") desktop();
else if (mode === "android") android();
else fail("usage: node scripts/third-party-notices.mjs desktop|android");
