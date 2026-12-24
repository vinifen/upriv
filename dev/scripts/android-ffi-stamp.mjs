#!/usr/bin/env node
/**
 * Writes the stamp (`stamp.mjs`) of the libupriv_ffi.so that
 * `build-android-ffi.sh` put in the Expo module, which runs this last. The
 * module's Gradle build checks it, so an APK never carries a library built
 * from other sources. Cargo's own list of what each library was built from
 * (`libupriv_ffi.d`) names the sources, those in vendor/ included.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { STAMPS, writeStamp } from "./stamp.mjs";

const devRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const moduleMain = "apps/mobile/modules/upriv-core/android/src/main";

/** The folder of each target's library in `jniLibs/`, by Rust target. */
const ABIS = {
  "aarch64-linux-android": "arm64-v8a",
  "armv7-linux-androideabi": "armeabi-v7a",
  "x86_64-linux-android": "x86_64",
};

/** What Cargo's list leaves out: the manifests, and the script itself. */
const PINS = [
  "Cargo.lock",
  "Cargo.toml",
  "crates/upriv-core/Cargo.toml",
  "crates/upriv-ffi/Cargo.toml",
  "crates/upriv-rpc/Cargo.toml",
  "rust-toolchain.toml",
  "scripts/build-android-ffi.sh",
  `${moduleMain}/java/uniffi/upriv_ffi/upriv_ffi.kt`,
];

/** @param {string} target */
function sources(target) {
  const list = path.join(devRoot, "target", target, "release/libupriv_ffi.d");
  const text = fs.readFileSync(list, "utf8");
  // `<library>: <source> <source> …`, a space inside a path written `\ `.
  return text
    .slice(text.indexOf(": ") + 2)
    .split(/(?<!\\)\s+/)
    .filter(Boolean)
    .map((file) => path.relative(devRoot, file.replaceAll("\\ ", " ")))
    .map((file) => file.split(path.sep).join("/"))
    .filter((file) => !file.startsWith("target/"));
}

const built = Object.values(ABIS).map((abi) => `${moduleMain}/jniLibs/${abi}/libupriv_ffi.so`);
const files = new Set([...built, ...PINS, ...Object.keys(ABIS).flatMap(sources)]);
writeStamp(devRoot, STAMPS.androidFfi, [...files].sort());
console.log(`Wrote ${STAMPS.androidFfi} (${files.size} files)`);
