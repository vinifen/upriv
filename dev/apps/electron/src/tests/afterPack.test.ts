import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const afterPack = require("../../scripts/afterPack.cjs").default as (context: {
  electronPlatformName: string;
  appOutDir: string;
  packager: { executableName: string };
}) => Promise<void>;

describe.skipIf(process.platform !== "linux")("afterPack Linux sandbox wrapper", () => {
  it("keeps sandbox for .deb and spoofed APPIMAGE, and probes userns for real AppImage", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "upriv-afterpack-"));
    const exe = path.join(root, "upriv-electron");
    // Dummy binary prints ELECTRON_DISABLE_SANDBOX and all arguments.
    fs.writeFileSync(
      exe,
      '#!/bin/sh\nprintf "DISABLE=%s\\nARGS=%s\\n" "${ELECTRON_DISABLE_SANDBOX:-}" "$*"\n',
      { mode: 0o755 },
    );

    await afterPack({
      electronPlatformName: "linux",
      appOutDir: root,
      packager: { executableName: "upriv-electron" },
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
    expect(debRun.stdout).toBe("DISABLE=\nARGS=--flag\n");

    // 2. Spoofed APPIMAGE=1 (not an existing file) → no --no-sandbox.
    const spoofRun = spawnSync(exe, ["--flag"], {
      env: { ...envWithoutAppImage, APPIMAGE: "1" },
      encoding: "utf8",
    });
    expect(spoofRun.status).toBe(0);
    expect(spoofRun.stdout).toBe("DISABLE=\nARGS=--flag\n");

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
      "DISABLE=1\nARGS=--no-sandbox --disable-setuid-sandbox --flag\n",
    );
  });
});
