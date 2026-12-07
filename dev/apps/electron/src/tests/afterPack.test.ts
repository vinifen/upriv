import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { FuseV1Options, FuseVersion } from "@electron/fuses";
import { afterEach, describe, expect, it } from "vitest";

type AfterPackContext = {
  electronPlatformName: string;
  appOutDir: string;
  packager: {
    executableName: string;
    projectDir: string;
    getResourcesDir: (appOutDir: string) => string;
    addElectronFuses: (context: AfterPackContext, fuses: object) => Promise<number>;
  };
};

// eslint-disable-next-line @typescript-eslint/no-require-imports
const afterPack = require("../../scripts/afterPack.cjs").default as (
  context: AfterPackContext,
) => Promise<void>;

type FuseFlip = { fuses: object; binary: string; wrapped: boolean };

const DUMMY_BINARY =
  '#!/bin/sh\nprintf "DISABLE=%s\\nCORE=%s\\nARGS=%s\\n" "${ELECTRON_DISABLE_SANDBOX:-}" "$(ulimit -c)" "$*"\n';

const NOTICES = "target/notices/desktop/THIRD-PARTY-NOTICES.txt";
const STAMP = "target/notices/desktop.sha256";

/** The folders each test made, removed after it. */
const madeDirs: string[] = [];

afterEach(() => {
  for (const dir of madeDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/**
 * An app electron-builder unpacked from a dev tree whose notices and lockfile
 * match their stamp: its resources hold the notices, and its folder holds
 * Electron's binary. The packager's fuse flip records the config and the
 * binary it finds.
 */
function packedApp(platform: string, flips: FuseFlip[] = []) {
  const devRoot = fs.mkdtempSync(path.join(os.tmpdir(), "upriv-afterpack-"));
  madeDirs.push(devRoot);
  const stamped = { [NOTICES]: "Upriv: third-party notices\n", "Cargo.lock": "version = 4\n" };
  let stamp = "";
  for (const [file, text] of Object.entries(stamped)) {
    fs.mkdirSync(path.dirname(path.join(devRoot, file)), { recursive: true });
    fs.writeFileSync(path.join(devRoot, file), text);
    stamp += `${createHash("sha256").update(text).digest("hex")}  ${file}\n`;
  }
  fs.writeFileSync(path.join(devRoot, STAMP), stamp);

  const appOutDir = path.join(devRoot, "unpacked");
  fs.mkdirSync(path.join(appOutDir, "resources"), { recursive: true });
  fs.copyFileSync(
    path.join(devRoot, NOTICES),
    path.join(appOutDir, "resources/THIRD-PARTY-NOTICES.txt"),
  );
  const executableName = "upriv-electron";
  fs.writeFileSync(path.join(appOutDir, executableName), DUMMY_BINARY, { mode: 0o755 });

  const context: AfterPackContext = {
    electronPlatformName: platform,
    appOutDir,
    packager: {
      executableName,
      projectDir: path.join(devRoot, "apps/electron"),
      getResourcesDir: (dir) => path.join(dir, "resources"),
      addElectronFuses: async (_context, fuses) => {
        flips.push({
          fuses,
          binary: fs.readFileSync(path.join(appOutDir, executableName), "utf8"),
          wrapped: fs.existsSync(path.join(appOutDir, `${executableName}.bin`)),
        });
        return 1;
      },
    },
  };
  return { context, devRoot, appOutDir };
}

describe("afterPack third-party notices", () => {
  it("stops before the fuses when the package holds no notices", async () => {
    const flips: FuseFlip[] = [];
    const { context, appOutDir } = packedApp("linux", flips);
    fs.rmSync(path.join(appOutDir, "resources/THIRD-PARTY-NOTICES.txt"));

    await expect(afterPack(context)).rejects.toThrow("the package holds no third-party notices");
    expect(flips).toEqual([]);
  });

  it("stops when a file the notices were written from changed since their stamp", async () => {
    const { context, devRoot } = packedApp("linux");
    fs.writeFileSync(path.join(devRoot, "Cargo.lock"), "version = 4\n# another crate\n");

    await expect(afterPack(context)).rejects.toThrow(
      "the third-party notices are out of date (Cargo.lock)",
    );
  });

  it("stops when the notices changed since their stamp, or have none", async () => {
    const { context, devRoot } = packedApp("linux");
    fs.appendFileSync(path.join(devRoot, NOTICES), "an edit\n");
    await expect(afterPack(context)).rejects.toThrow(`out of date (${NOTICES})`);

    fs.rmSync(path.join(devRoot, STAMP));
    await expect(afterPack(context)).rejects.toThrow(`out of date (${STAMP})`);
  });
});

describe("afterPack fuses", () => {
  it("flips RunAsNode, NODE_OPTIONS, and the inspect arguments off on Electron's binary before the Linux wrap", async () => {
    const flips: FuseFlip[] = [];
    const { context } = packedApp("linux", flips);

    await afterPack(context);

    expect(flips).toEqual([
      {
        fuses: {
          version: FuseVersion.V1,
          resetAdHocDarwinSignature: false,
          [FuseV1Options.RunAsNode]: false,
          [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
          [FuseV1Options.EnableNodeCliInspectArguments]: false,
        },
        binary: DUMMY_BINARY,
        wrapped: false,
      },
    ]);
  });

  it("signs a Mac app ad hoc again after the flip", async () => {
    const flips: FuseFlip[] = [];
    const { context } = packedApp("darwin", flips);

    await afterPack(context);

    expect(flips).toHaveLength(1);
    expect(flips[0].fuses).toMatchObject({ resetAdHocDarwinSignature: true });
  });
});

describe.skipIf(process.platform !== "linux")("afterPack Linux sandbox wrapper", () => {
  it("keeps sandbox for .deb and spoofed APPIMAGE, probes userns for real AppImage, and turns core files off", async () => {
    // The dummy binary prints ELECTRON_DISABLE_SANDBOX, its core file limit, and all arguments.
    const { context, appOutDir } = packedApp("linux");
    const exe = path.join(appOutDir, "upriv-electron");

    await afterPack(context);

    const realBin = path.join(appOutDir, "upriv-electron.bin");
    expect(fs.existsSync(realBin)).toBe(true);

    // Valid bash syntax.
    const syntax = spawnSync("bash", ["-n", exe], { encoding: "utf8" });
    expect(syntax.status).toBe(0);

    // 1. No APPIMAGE (.deb / unpacked) → no --no-sandbox.
    const envWithoutAppImage = { ...process.env };
    delete envWithoutAppImage.APPIMAGE;
    delete envWithoutAppImage.ELECTRON_DISABLE_SANDBOX;
    const debRun = spawnSync(exe, ["--flag"], { env: envWithoutAppImage, encoding: "utf8" });
    expect(debRun.status).toBe(0);
    expect(debRun.stdout).toBe("DISABLE=\nCORE=0\nARGS=--flag\n");

    // 2. Spoofed APPIMAGE=1 (not an existing file) → no --no-sandbox.
    const spoofRun = spawnSync(exe, ["--flag"], {
      env: { ...envWithoutAppImage, APPIMAGE: "1" },
      encoding: "utf8",
    });
    expect(spoofRun.status).toBe(0);
    expect(spoofRun.stdout).toBe("DISABLE=\nCORE=0\nARGS=--flag\n");

    // 3. Real APPIMAGE file with a failing `unshare` on PATH → falls back to --no-sandbox.
    const fakeAppImage = path.join(appOutDir, "Upriv.AppImage");
    fs.writeFileSync(fakeAppImage, "appimage");
    const fakeBin = path.join(appOutDir, "fake-bin");
    fs.mkdirSync(fakeBin);
    fs.writeFileSync(path.join(fakeBin, "unshare"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const fallbackRun = spawnSync(exe, ["--flag"], {
      env: {
        ...envWithoutAppImage,
        APPIMAGE: fakeAppImage,
        PATH: `${fakeBin}:${envWithoutAppImage.PATH ?? ""}`,
      },
      encoding: "utf8",
    });
    expect(fallbackRun.status).toBe(0);
    expect(fallbackRun.stdout).toBe(
      "DISABLE=1\nCORE=0\nARGS=--no-sandbox --disable-setuid-sandbox --flag\n",
    );
  });
});
