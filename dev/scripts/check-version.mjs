#!/usr/bin/env node
/**
 * Check the product version, Node runtime and direct npm dependency pins.
 * Run via: node dev/scripts/check-version.mjs  (also wired into ./r l and ./r c)
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { androidVersionCode } from "./android-version-code.mjs";

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const devRoot = path.resolve(scriptsDir, "..");
const repoRoot = path.resolve(devRoot, "..");
const versionPath = path.join(repoRoot, "VERSION");

if (!fs.existsSync(versionPath)) {
  console.error(`Missing ${versionPath}`);
  process.exit(1);
}

const expected = fs.readFileSync(versionPath, "utf8").trim();
const mismatches = [];

const nodeVersion = fs.readFileSync(path.join(devRoot, ".nvmrc"), "utf8").trim();
if (process.versions.node !== nodeVersion) {
  mismatches.push(`Node ${process.versions.node} (expected ${nodeVersion}, run nvm use in dev/)`);
}

const exactVersion = /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/;
function checkManifest(relativePath, versioned = true) {
  const filePath = path.join(devRoot, relativePath);
  const json = JSON.parse(fs.readFileSync(filePath, "utf8"));
  if (versioned && json.version !== expected) {
    mismatches.push(`${relativePath}: ${json.version} (expected ${expected})`);
  }
  if (json.engines?.node !== nodeVersion) {
    mismatches.push(`${relativePath}: engines.node must equal ${nodeVersion}`);
  }
  for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    for (const [name, spec] of Object.entries(json[field] ?? {})) {
      // Local packages are versioned alongside the app in this repository.
      if (!spec.startsWith("file:") && !exactVersion.test(spec)) {
        mismatches.push(`${relativePath}: ${field}.${name} must be pinned (found ${spec})`);
      }
    }
  }
}

function checkExpoVersion() {
  const filePath = path.join(devRoot, "apps/mobile/app.json");
  const json = JSON.parse(fs.readFileSync(filePath, "utf8"));
  if (json.expo?.version !== expected) {
    mismatches.push(`apps/mobile/app.json expo.version: ${json.expo?.version} (expected ${expected})`);
  }
  const versionCode = androidVersionCode(expected);
  if (json.expo?.android?.versionCode !== versionCode) {
    mismatches.push(
      `apps/mobile/app.json expo.android.versionCode: ${json.expo?.android?.versionCode} (expected ${versionCode})`,
    );
  }
}

function checkCargoWorkspaceVersion() {
  const filePath = path.join(devRoot, "Cargo.toml");
  const content = fs.readFileSync(filePath, "utf8");
  const match = content.match(/\[workspace\.package\][\s\S]*?\nversion\s*=\s*"([^"]+)"/);
  const found = match?.[1];
  if (found !== expected) {
    mismatches.push(`Cargo.toml [workspace.package].version: ${found ?? "?"} (expected ${expected})`);
  }
}

checkManifest("package.json", false);
checkManifest("js-lint/package.json", false);
for (const target of [
  "apps/desktop/package.json",
  "apps/electron/package.json",
  "apps/mobile/package.json",
  "apps/mobile/modules/upriv-core/package.json",
  "apps/shared/package.json",
]) {
  checkManifest(target);
}
checkExpoVersion();
checkCargoWorkspaceVersion();

if (mismatches.length > 0) {
  console.error("Version check failed. Use npm run sync-version --prefix dev for product versions only.\n");
  for (const line of mismatches) console.error(`  • ${line}`);
  process.exit(1);
}

console.log(`version OK (${expected})`);
