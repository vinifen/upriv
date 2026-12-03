import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  PORTABLE_LAUNCHER_MARK,
  wrapAppImageFile,
  wrapPortableAppImage,
} from "../portableAppImage";

describe("wrapPortableAppImage", () => {
  it("keeps the payload after the launcher and does not wrap twice", () => {
    const payload = Buffer.from("not-an-elf-but-the-bytes-we-keep\n$(echo HACKED)\n");
    const wrapped = wrapPortableAppImage(payload);
    expect(wrapped.subarray(0, PORTABLE_LAUNCHER_MARK.length)).toEqual(PORTABLE_LAUNCHER_MARK);
    expect(wrapped.subarray(wrapped.length - payload.length)).toEqual(payload);

    const root = fs.mkdtempSync(path.join(os.tmpdir(), "upriv-portable-"));
    const file = path.join(root, "Upriv.AppImage");
    const cache = path.join(root, "cache");
    fs.writeFileSync(file, wrapped, { mode: 0o755 });
    const ran = spawnSync(file, [], {
      env: { ...process.env, UPRIV_PORTABLE_TEST_ECHO: "1", XDG_CACHE_HOME: cache },
      encoding: "utf8",
    });
    expect(ran.status).toBe(0);
    expect(ran.stdout).not.toContain("HACKED");
    const [portableFile, extracted] = ran.stdout.trim().split("\n");
    expect(portableFile).toBe(file);
    expect(fs.readFileSync(extracted)).toEqual(payload);

    wrapAppImageFile(file);
    expect(fs.readFileSync(file)).toEqual(wrapped);
  });

  it("restricts cache directory permissions and removes stale extracted versions", () => {
    const payload = Buffer.from("#!/bin/sh\necho ok\n");
    const wrapped = wrapPortableAppImage(payload);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "upriv-portable-prune-"));
    const file = path.join(root, "Upriv.AppImage");
    const cache = path.join(root, "cache");
    const destDir = path.join(cache, "upriv", "appimage");
    fs.mkdirSync(destDir, { recursive: true, mode: 0o755 });
    const stale = path.join(destDir, "1-1.AppImage");
    fs.writeFileSync(stale, "old-binary");
    fs.writeFileSync(file, wrapped, { mode: 0o755 });

    const ran = spawnSync(file, [], {
      env: { ...process.env, UPRIV_PORTABLE_TEST_ECHO: "1", XDG_CACHE_HOME: cache },
      encoding: "utf8",
    });
    expect(ran.status).toBe(0);
    const [, extracted] = ran.stdout.trim().split("\n");
    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(extracted)).toBe(true);
    expect(fs.statSync(destDir).mode & 0o777).toBe(0o700);
  });

  it("uses a private temporary directory and cleans it up when HOME and XDG_CACHE_HOME are unset", () => {
    const payload = Buffer.from("#!/bin/sh\nprintf '%s\\n' \"$0\"\nexit 7\n");
    const wrapped = wrapPortableAppImage(payload);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "upriv-portable-tmp-"));
    const tmpBase = path.join(root, "tmp");
    fs.mkdirSync(tmpBase, { recursive: true });
    const file = path.join(root, "Upriv.AppImage");
    fs.writeFileSync(file, wrapped, { mode: 0o755 });

    const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", TMPDIR: tmpBase };
    const ran = spawnSync(file, [], { env, encoding: "utf8" });
    expect(ran.status).toBe(7);
    const executedPath = ran.stdout.trim();
    const extractedDir = path.dirname(executedPath);
    expect(extractedDir.startsWith(path.join(tmpBase, "upriv-appimage."))).toBe(true);
    expect(extractedDir).not.toBe(path.join(tmpBase, "upriv", "appimage"));
    expect(fs.existsSync(extractedDir)).toBe(false);
  });
});
