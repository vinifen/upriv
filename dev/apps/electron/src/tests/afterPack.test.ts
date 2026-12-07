import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { FuseV1Options, FuseVersion } from "@electron/fuses";
import { describe, expect, it } from "vitest";

type AfterPackContext = {
  electronPlatformName: string;
  appOutDir: string;
  packager: {
    executableName: string;
    addElectronFuses: (context: AfterPackContext, fuses: object) => Promise<number>;
  };
};

// eslint-disable-next-line @typescript-eslint/no-require-imports
const afterPack = require("../../scripts/afterPack.cjs").default as (
  context: AfterPackContext,
) => Promise<void>;

type FuseFlip = { fuses: object; binary: string; wrapped: boolean };

/** A packager whose fuse flip records the config and the binary it finds. */
function packagerAt(appOutDir: string, flips: FuseFlip[]): AfterPackContext["packager"] {
  const executableName = "upriv-electron";
  return {
    executableName,
    addElectronFuses: async (_context, fuses) => {
      flips.push({
        fuses,
        binary: fs.readFileSync(path.join(appOutDir, executableName), "utf8"),
        wrapped: fs.existsSync(path.join(appOutDir, `${executableName}.bin`)),
      });
      return 1;
    },
  };
}

const DUMMY_BINARY =
  '#!/bin/sh\nprintf "DISABLE=%s\\nCORE=%s\\nARGS=%s\\n" "${ELECTRON_DISABLE_SANDBOX:-}" "$(ulimit -c)" "$*"\n';

describe("afterPack fuses", () => {
  it("flips RunAsNode, NODE_OPTIONS, and the inspect arguments off on Electron's binary before the Linux wrap", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "upriv-afterpack-"));
    fs.writeFileSync(path.join(root, "upriv-electron"), DUMMY_BINARY, { mode: 0o755 });
    const flips: FuseFlip[] = [];

    await afterPack({
      electronPlatformName: "linux",
      appOutDir: root,
      packager: packagerAt(root, flips),
    });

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
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "upriv-afterpack-"));
    fs.writeFileSync(path.join(root, "upriv-electron"), DUMMY_BINARY, { mode: 0o755 });
    const flips: FuseFlip[] = [];

    await afterPack({
      electronPlatformName: "darwin",
      appOutDir: root,
      packager: packagerAt(root, flips),
    });

    expect(flips).toHaveLength(1);
    expect(flips[0].fuses).toMatchObject({ resetAdHocDarwinSignature: true });
  });
});

describe.skipIf(process.platform !== "linux")("afterPack Linux sandbox wrapper", () => {
  it("keeps sandbox for .deb and spoofed APPIMAGE, probes userns for real AppImage, and turns core files off", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "upriv-afterpack-"));
    const exe = path.join(root, "upriv-electron");
    // Dummy binary prints ELECTRON_DISABLE_SANDBOX, its core file limit, and all arguments.
    fs.writeFileSync(exe, DUMMY_BINARY, { mode: 0o755 });

    await afterPack({
      electronPlatformName: "linux",
      appOutDir: root,
      packager: packagerAt(root, []),
    });

    const realBin = path.join(root, "upriv-electron.bin");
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
    const fakeAppImage = path.join(root, "Upriv.AppImage");
    fs.writeFileSync(fakeAppImage, "appimage");
    const fakeBin = path.join(root, "fake-bin");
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
