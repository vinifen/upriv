/**
 * afterPack hooks: the third-party notices check, Electron's fuses, the Linux
 * launcher wrap, and the Windows .exe icon embed.
 *
 * Windows: electron-builder's built-in rcedit path pulls `winCodeSign`, whose
 * cache extract needs Developer Mode (symlinks). We keep
 * `signAndEditExecutable: false` and apply the icon with the `rcedit`
 * devDependency (vendored `bin/rcedit-*.exe`, integrity via package-lock).
 * Linux packaging never runs that binary.
 */
const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");
const { spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const { FuseV1Options, FuseVersion } = require("@electron/fuses");

const requireFromHere = createRequire(__filename);

/** The module that reads the stamp of the third-party notices. */
const STAMP_MODULE = path.join(__dirname, "../../../scripts/stamp.mjs");

/**
 * The third-party notices every package carries in its resources
 * (`extraResources`), which `npm run build:notices` writes with their stamp.
 * electron-builder only warns about a resource it cannot find, so this stops
 * the build when the package holds no notices, or when the stamp no longer
 * matches them, or the lockfiles, package lists, and version they were
 * written from.
 */
async function checkNotices(context) {
  const notices = path.join(
    context.packager.getResourcesDir(context.appOutDir),
    "THIRD-PARTY-NOTICES.txt",
  );
  if (!fs.existsSync(notices)) {
    throw new Error(
      "[afterPack] the package holds no third-party notices: run `npm run build:notices` in apps/electron",
    );
  }
  const { STAMPS, staleFiles } = await import(pathToFileURL(STAMP_MODULE).href);
  const devRoot = path.resolve(context.packager.projectDir, "../..");
  const stale = staleFiles(devRoot, STAMPS.desktopNotices);
  if (stale.length) {
    throw new Error(
      `[afterPack] the third-party notices are out of date (${stale.join(", ")}): run \`npm run build:notices\` in apps/electron`,
    );
  }
}

/**
 * The fuses written into the Electron binary. This hook flips them first, on
 * Electron's own binary, before the Linux wrap renames it and before rcedit
 * edits the Windows exe. electron-builder's `electronFuses` runs after this
 * hook, where the Linux wrapper script stands in the binary's place.
 * - RunAsNode off: `ELECTRON_RUN_AS_NODE` cannot start Upriv as plain Node.
 * - EnableNodeOptionsEnvironmentVariable off: `NODE_OPTIONS` cannot load code
 *   into the main process.
 * - EnableNodeCliInspectArguments off: `--inspect` and its kin cannot open a
 *   debugger on the main process.
 * The other fuses keep Electron's defaults. A Mac app is signed ad hoc again,
 * since the flip breaks the signature it came with.
 */
function electronFuses(context) {
  return {
    version: FuseVersion.V1,
    resetAdHocDarwinSignature: context.electronPlatformName === "darwin",
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
  };
}

function resolveRceditExe() {
  // `rcedit` is ESM-only; resolve the package entry, then the vendored exe.
  const entry = requireFromHere.resolve("rcedit");
  const exeName =
    process.arch === "ia32" || process.arch === "arm" ? "rcedit.exe" : "rcedit-x64.exe";
  const exe = path.join(path.dirname(entry), "..", "bin", exeName);
  if (!fs.existsSync(exe)) {
    throw new Error(`[afterPack] rcedit binary missing at ${exe} — run npm ci in apps/electron`);
  }
  return exe;
}

function applyWindowsIcon(context) {
  const appOutDir = context.appOutDir;
  const executableName =
    context.packager.executableName ||
    context.packager.appInfo?.productFilename ||
    context.packager.appInfo?.name ||
    "Upriv";
  const exePath = path.join(appOutDir, `${executableName}.exe`);
  const iconPath = path.join(__dirname, "../build/icons/icon.ico");

  if (!fs.existsSync(exePath)) {
    console.warn(`[afterPack] skip win icon: missing ${exePath}`);
    return;
  }
  if (!fs.existsSync(iconPath)) {
    console.warn(`[afterPack] skip win icon: missing ${iconPath}`);
    return;
  }

  const rcedit = resolveRceditExe();
  const result = spawnSync(rcedit, [exePath, "--set-icon", iconPath], {
    encoding: "utf8",
  });
  if (result.status !== 0) {
    throw new Error(
      `[afterPack] rcedit failed (status ${result.status}): ${result.stderr || result.stdout}`,
    );
  }
  console.log(`[afterPack] embedded Windows icon into ${executableName}.exe`);
}

/**
 * Linux AppImage FUSE mounts with `nosuid`, so `chrome-sandbox` cannot work.
 * Chromium builds its OS sandbox from unprivileged user namespaces when the
 * kernel allows them; only when those are blocked (e.g. Ubuntu 23.10+ AppArmor
 * restriction) does Chromium fall back to the SUID helper and abort in
 * `setuid_sandbox_host.cc` *before* Electron main.js runs.
 *
 * ## Why we wrap *all* Linux linux-unpacked trees (AppImage + .deb)
 *
 * electron-builder builds AppImage and .deb from the **same** `linux-unpacked`
 * tree, so afterPack wraps once and decides at **runtime**:
 * - `$APPIMAGE` names an existing file **and** unprivileged user namespaces are
 *   unavailable (`! userns_sandbox_works`) → pass `--no-sandbox` (under this
 *   fallback Chromium's OS sandbox is off and `webPreferences.sandbox: true`
 *   keeps only the sandboxed preload).
 * - `$APPIMAGE` names an existing file **and** user namespaces work → keep
 *   Chromium's user-namespace sandbox enabled.
 * - otherwise (`.deb` / unpacked) → run the real binary with `chrome-sandbox`.
 *
 * Requiring `-f "$APPIMAGE"` ensures a spoofed `APPIMAGE=1` on a `.deb` install
 * does not drop `chrome-sandbox`. AppImageKit always sets a path to a file.
 *
 * `--no-sandbox` stays out of package.json: `linux.executableArgs` would reach
 * the `.deb` too, and `appImage.executableArgs` is `[]` because electron-builder
 * otherwise writes `--no-sandbox` into the AppImage's desktop entry.
 *
 * The wrapper also sets the core file limit to 0 before it starts the binary,
 * so a crash of Electron or of the daemon leaves no core file.
 */
function wrapLinuxExecutable(context) {
  const appOutDir = context.appOutDir;
  const executableName = context.packager.executableName;
  const binaryPath = path.join(appOutDir, executableName);
  const realBinaryPath = path.join(appOutDir, `${executableName}.bin`);

  if (!fs.existsSync(binaryPath)) {
    console.warn(`[afterPack] skip: missing ${binaryPath}`);
    return;
  }

  // electron-builder empties the unpacked folder before each pack, so the file
  // here is always Electron's binary.
  fs.renameSync(binaryPath, realBinaryPath);

  // Resolve symlinks: /usr/bin/upriv-electron → alternatives → /opt/Upriv/…
  // so dirname("$0") is not /usr/bin (missing .bin beside the PATH link).
  const wrapper = `#!/bin/bash
set -euo pipefail
SOURCE="\${BASH_SOURCE[0]}"
while [ -L "\$SOURCE" ]; do
  DIR="\$(cd "\$(dirname "\$SOURCE")" && pwd)"
  SOURCE="\$(readlink "\$SOURCE")"
  [[ "\$SOURCE" != /* ]] && SOURCE="\$DIR/\$SOURCE"
done
DIR="\$(cd "\$(dirname "\$SOURCE")" && pwd)"

# Chromium builds its sandbox from unprivileged user namespaces when it can.
# The AppImage's FUSE mount is nosuid, so the SUID helper never works from it,
# and Chromium aborts at start when it has to fall back to it. Any doubt falls back.
userns_sandbox_works() {
  [ "\$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null || echo 0)" = 0 ] || return 1
  [ "\$(cat /proc/sys/kernel/unprivileged_userns_clone 2>/dev/null || echo 1)" = 1 ] || return 1
  [ "\$(cat /proc/sys/user/max_user_namespaces 2>/dev/null || echo 0)" != 0 ] || return 1
  command -v unshare >/dev/null 2>&1 || return 1
  unshare --user --map-root-user --net true >/dev/null 2>&1
}

# A crash writes no core file: it would hold what the processes had in RAM,
# open vaults' files and keys among it.
ulimit -c 0 2>/dev/null || true

# AppImageKit sets APPIMAGE to the real file; .deb does not — keep chrome-sandbox.
# Require -f so a spoofed APPIMAGE=1 cannot disable sandbox on .deb.
# Keep Chromium's user-namespace sandbox inside AppImage whenever allowed.
if [ -n "\${APPIMAGE:-}" ] && [ -f "\$APPIMAGE" ] && ! userns_sandbox_works; then
  export ELECTRON_DISABLE_SANDBOX=1
  exec "\$DIR/${executableName}.bin" --no-sandbox --disable-setuid-sandbox "\$@"
fi
exec "\$DIR/${executableName}.bin" "\$@"
`;

  fs.writeFileSync(binaryPath, wrapper, { mode: 0o755 });
  console.log(
    `[afterPack] wrapped ${executableName} → ${executableName}.bin (no-sandbox only when APPIMAGE is set and userns sandbox is unavailable)`,
  );
}

exports.default = async function afterPack(context) {
  await checkNotices(context);
  await context.packager.addElectronFuses(context, electronFuses(context));
  if (context.electronPlatformName === "win32") {
    applyWindowsIcon(context);
    return;
  }
  if (context.electronPlatformName === "linux") {
    wrapLinuxExecutable(context);
  }
};
